import pTimeout from 'p-timeout';

import {
  Core,
  IncomingRequest,
  NameAddrHeader,
  OutgoingRequest,
  SessionDescriptionHandlerModifiers
} from 'sip.js';

import { Invitation } from 'sip.js/lib/api/invitation';
import { Inviter } from 'sip.js/lib/api/inviter';
import { InviterInviteOptions } from 'sip.js/lib/api/inviter-invite-options';
import { InvitationRejectOptions } from 'sip.js/lib/api/invitation-reject-options';
import { Referrer } from 'sip.js/lib/api/referrer';
import { Session as UserAgentSession } from 'sip.js/lib/api/session';
import { SessionState } from 'sip.js/lib/api/session-state';
import { UserAgent } from 'sip.js/lib/api/user-agent';
import { SessionStatus } from './enums';
import { createFrozenProxy } from './lib/freeze';
import { log } from './logger';
import { checkAudioConnected } from './session-health';
import { InternalSession, SessionMedia } from './session-media';
import { SessionStats } from './session-stats';
import * as Time from './time';
import { IMedia, IRemoteIdentity } from './types';
import { EventEmitter } from 'node:events';

export interface ISession extends EventEmitter<{
  terminated: [{ id: string }];
  statusUpdate: [{ id: string; status: SessionStatus }];
  callQualityUpdate: [{ id: string }, SessionStats];
  remoteIdentityUpdate: [{ id: string }, IRemoteIdentity];
  bye: [];
  progressUpdate: [{ message: Core.IncomingMessage }];
  dtmf: [{ id: string; tones: string }];
}> {
  readonly id: string;
  readonly media: SessionMedia;
  readonly stats: SessionStats;
  readonly audioConnected: Promise<void>;
  readonly isIncoming: boolean;
  saidBye: boolean;
  holdState: boolean;
  status: SessionStatus;
  dtmfTonesSent: string;

  /**
   * The remote identity of this session.
   * @returns {IRemoteIdentity}
   */
  remoteIdentity: IRemoteIdentity;

  /**
   * The local stream of this session.
   * @returns {MediaStream}
   */
  localStream: MediaStream;

  /**
   * The remote stream of this session.
   * @returns {MediaStream}
   */
  remoteStream: MediaStream;

  /**
   * @returns {boolean} if auto answer is on for this session.
   */
  autoAnswer: boolean;

  /**
   * @returns {string} Phone number of the remote identity.
   */
  phoneNumber: string;

  /**
   * @returns {Date} Starting time of the call.
   */
  startTime: Date;

  /**
   * @returns {Date} End time of the call.
   */
  endTime?: Date;

  from: NameAddrHeader;

  request: IncomingRequest | OutgoingRequest;

  accept(): Promise<ISessionAccept | void>;
  reject(rejectOptions?: InvitationRejectOptions): Promise<void>;
  cancel(): Promise<void>;
  /**
   * Terminate the session.
   */
  terminate(): Promise<Core.OutgoingByeRequest>;

  /**
   * Promise that resolves when the session is accepted or rejected.
   * @returns Promise<ISessionAccept>
   */
  accepted(): Promise<ISessionAccept>;

  tried(): Promise<void>;

  /**
   * Promise that resolves when the session is terminated.
   */
  terminated(): Promise<string | void>;

  reinvite(): Promise<void>;

  /**
   * Put the session on hold.
   */
  hold(): Promise<boolean>;

  /**
   * Take the session out of hold.
   */
  unhold(): Promise<boolean>;

  /**
   * Blind transfer the current session to a target number.
   * @param {string} target - Number to transfer to.
   */
  blindTransfer(target: string): Promise<boolean>;
  attendedTransfer(target: ISession): Promise<boolean>;
  bye(): void;

  /**
   * Send one or more DTMF tones.
   * @param tones May only contain the characters `0-9A-D#*,`
   */
  dtmf(tones: string): void;
}

/**
 * SIP already returns a reasonPhrase but for backwards compatibility purposes
 * we use this mapping to return an additional reasonCause.
 */
const CAUSE_MAPPING = {
  480: 'temporarily_unavailable',
  484: 'address_incomplete',
  486: 'busy',
  487: 'request_terminated'
};

export interface ISessionAccept {
  accepted: boolean;
  rejectCode?: number;
  rejectCause?: string;
  rejectPhrase?: string;
}

export interface ISessionCancelled {
  reason?: string;
}

/**
 * @hidden
 */
export class SessionImpl
  extends EventEmitter<{
    terminated: [{ id: string }];
    statusUpdate: [{ id: string; status: string }];
    callQualityUpdate: [{ id: string }, SessionStats];
    remoteIdentityUpdate: [{ id: string }, IRemoteIdentity];
    bye: [];
    progressUpdate: [{ message: Core.IncomingMessage }];
    dtmf: [{ id: string; tones: string }];
  }>
  implements ISession
{
  public readonly id: string;
  public readonly media: SessionMedia;
  public readonly stats: SessionStats;
  public readonly audioConnected: Promise<void>;
  public readonly isIncoming: boolean;
  public saidBye: boolean;
  public holdState: boolean;
  public status: SessionStatus = SessionStatus.TRYING;
  public dtmfTonesSent: string = '';
  private started: Date;

  protected acceptedPromise!: Promise<ISessionAccept>;
  protected inviteOptions?: InviterInviteOptions;
  protected session: Inviter | Invitation;
  protected terminatedReason?: string;
  protected cancelled?: ISessionCancelled;
  protected _remoteIdentity: IRemoteIdentity;

  private acceptPromise?: Promise<void>;
  private rejectPromise?: Promise<void>;
  private terminatedPromise: Promise<string | void>;
  private reinvitePromise?: Promise<ISessionAccept | void>;

  private onTerminated: (sessionId: string) => void;

  protected constructor({
    session,
    media,
    onTerminated,
    isIncoming
  }: {
    session: Inviter | Invitation;
    media: IMedia;
    onTerminated: (sessionId: string) => void;
    isIncoming: boolean;
  }) {
    super();
    this.session = session;
    this.id = session.request.callId;
    this.media = new SessionMedia(this, media);
    this.media.on('mediaFailure', () => {
      this.session.bye();
    });
    this.onTerminated = onTerminated;
    this.isIncoming = isIncoming;

    this.started = session.startTime ?? new Date();

    // Session stats will calculate a MOS value of the inbound channel every 5
    // seconds.
    // TODO: make this setting configurable.
    this.stats = new SessionStats(this.session, {
      statsInterval: 5 * Time.second
    });

    // Terminated promise will resolve when the session is terminated. It will
    // be rejected when there is some fault is detected with the session after it
    // has been accepted.
    this.terminatedPromise = new Promise(resolve => {
      this.session.stateChange.on((newState: SessionState) => {
        if (newState === SessionState.Terminated) {
          this.onTerminated(this.id);
          this.emit('terminated', { id: this.id });
          this.status = SessionStatus.TERMINATED;
          this.emit('statusUpdate', { id: this.id, status: this.status });

          // Make sure the stats timer stops periodically quering the peer
          // connections statistics.
          this.stats.clearStatsTimer();

          // The cancelled object is currently only used by an Invitation.
          // For instance when an incoming call is cancelled by the other
          // party or system (i.e. call completed elsewhere).
          resolve(this.cancelled ? this.cancelled.reason : undefined);
        }
      });
    });

    this._remoteIdentity = this.extractRemoteIdentity();

    // Track if the other side said bye before terminating.
    this.saidBye = false;
    this.session.once('bye', () => {
      this.saidBye = true;
    });

    this.holdState = false;

    this.stats.on('statsUpdated', () => {
      this.emit('callQualityUpdate', { id: this.id }, this.stats);
    });

    // Promise that will resolve when the session's audio is connected.
    // TODO: make these settings configurable.
    this.audioConnected = checkAudioConnected(this.session, {
      checkInterval: 0.5 * Time.second,
      noAudioTimeout: 10 * Time.second
    });
  }

  get remoteIdentity(): IRemoteIdentity {
    return this._remoteIdentity;
  }

  get autoAnswer(): boolean {
    const callInfo = this.session.request.headers['Call-Info'];
    if (callInfo && callInfo[0]) {
      // ugly, not sure how to check if object with TS agreeing on my methods
      return (callInfo[0] as { parsed?: unknown; raw: string }).raw.includes('answer-after=0');
    }

    return false;
  }

  get phoneNumber(): string {
    if (this.isIncoming) {
      return this.remoteIdentity.phoneNumber;
    } else {
      return this.session.request.to.uri.user ?? '';
    }
  }

  get startTime(): Date {
    return this.started;
  }

  get endTime(): Date | undefined {
    return this.session.endTime;
  }

  get request(): Core.OutgoingRequestMessage | Core.IncomingRequestMessage {
    return this.session.request;
  }

  get from(): Core.NameAddrHeader {
    return this.session.request.from;
  }

  public accept(): Promise<void> {
    throw new Error('Should be implemented in superclass');
  }

  public reject(): Promise<void> {
    throw new Error('Should be implemented in superclass');
  }

  public accepted(): Promise<ISessionAccept> {
    throw new Error('Should be implemented in superclass');
  }

  public tried(): Promise<void> {
    throw new Error('Should be implemented in superclass');
  }

  public cancel(): Promise<void> {
    throw new Error('Should be implemented in superclass');
  }

  public terminate(): Promise<Core.OutgoingByeRequest> {
    return this.bye();
  }

  public terminated(): Promise<string | void> {
    return this.terminatedPromise;
  }

  public async reinvite(modifiers: SessionDescriptionHandlerModifiers = []): Promise<void> {
    this.reinvitePromise = new Promise<ISessionAccept | void>((resolve, reject) => {
      this.session.invite(
        this.makeInviteOptions({
          onAccept: resolve,
          onReject: reject,
          onRejectThrow: reject,
          onProgress: resolve,
          onTrying: resolve,
          sessionDescriptionHandlerModifiers: modifiers
        })
      );
    });
    await this.reinvitePromise;
  }

  public hold(): Promise<boolean> {
    return this.setHoldState(true);
  }

  public unhold(): Promise<boolean> {
    return this.setHoldState(false);
  }

  public async blindTransfer(target: string): Promise<boolean> {
    const uri = UserAgent.makeURI(target);
    if (uri === undefined) {
      throw new Error('blindTransfer target invalid URI');
    }

    return this.transfer(uri).then(success => {
      if (success) {
        this.bye();
      }

      return Promise.resolve(success);
    });
  }

  public async attendedTransfer(target: SessionImpl): Promise<boolean> {
    return this.transfer(target.session).then(success => {
      if (success) {
        this.bye();
      }

      return Promise.resolve(success);
    });
  }

  /**
   * Reconfigure the WebRTC peerconnection.
   */
  public rebuildSessionDescriptionHandler(): void {
    (this.session as any)._sessionDescriptionHandler = undefined;
    (this.session as any).setupSessionDescriptionHandler();
  }

  public bye(): Promise<Core.OutgoingByeRequest> {
    return this.session.bye();
  }

  /**
   * Returns true if the DTMF was successful.
   */
  public dtmf(tones: string, options?: unknown): boolean {
    // Unfortunately there is no easy way to give feedback about the DTMF
    // tones. SIP.js uses one of two methods for sending the DTMF:
    //
    // 1. RTP (via the SDH)
    // Internally returns a `boolean` for the whole string.
    //
    // 2. INFO (websocket)
    //
    // Sends one tone after the other where the timeout is determined by the kind
    // of tone send. If one tone fails, the entire sequence is cleared. There is
    // no feedback about the failure.
    //
    // For now only use the RTP method using the session description handler.
    if (this.session.sessionDescriptionHandler === undefined) {
      return false;
    }
    const success = this.session.sessionDescriptionHandler.sendDtmf(tones, options);
    if (success) {
      this.dtmfTonesSent += tones;
      this.emit('dtmf', { id: this.id, tones });
    }
    return success;
  }

  public get localStream() {
    return (this.session as unknown as InternalSession).__streams.localStream.stream;
  }

  public get remoteStream() {
    return (this.session as unknown as InternalSession).__streams.remoteStream;
  }

  public freeze() {
    const properties = [
      'audioConnected',
      'autoAnswer',
      'endTime',
      'holdState',
      'id',
      'isIncoming',
      'media',
      'phoneNumber',
      'remoteIdentity',
      'from',
      'request',
      'saidBye',
      'startTime',
      'stats',
      'status',
      'accept',
      'accepted',
      'attendedTransfer',
      'blindTransfer',
      'bye',
      'dtmf',
      'hold',
      'reinvite',
      'reject',
      'cancel',
      'terminate',
      'terminated',
      'unhold',
      'on',
      'once',
      'removeAllListeners',
      'removeListener',
      'cancel',
      'tried',
      'localStream',
      'remoteStream',
      'dtmfTonesSent'
    ] as const;
    return createFrozenProxy<ISession, (typeof properties)[number]>(
      {},
      this as ISession,
      properties
    );
  }

  protected makeInviteOptions({
    onAccept,
    onReject,
    onRejectThrow,
    onProgress,
    onTrying,
    sessionDescriptionHandlerModifiers = []
  }: {
    onAccept: (value: ISessionAccept | PromiseLike<ISessionAccept>) => void;
    onReject: (value: ISessionAccept | PromiseLike<ISessionAccept>) => void;
    onRejectThrow: (value: unknown) => void;
    onProgress: () => void;
    onTrying: () => void;
    sessionDescriptionHandlerModifiers?: SessionDescriptionHandlerModifiers;
  }) {
    return {
      requestDelegate: {
        onAccept: () => {
          this.status = SessionStatus.ACTIVE;
          this.emit('statusUpdate', { id: this.id, status: this.status });
          this._remoteIdentity = this.extractRemoteIdentity();
          this.emit('remoteIdentityUpdate', this, this.remoteIdentity);

          onAccept({ accepted: true });
        },
        onReject: ({ message }: Core.IncomingResponse) => {
          log.info('Session is rejected.', this.constructor.name);
          log.debug(JSON.stringify(message), this.constructor.name);

          onReject({
            accepted: false,
            rejectCode: message.statusCode,
            rejectCause:
              message.statusCode !== undefined && message.statusCode in CAUSE_MAPPING
                ? CAUSE_MAPPING[message.statusCode as keyof typeof CAUSE_MAPPING]
                : undefined,
            rejectPhrase: message.reasonPhrase
          });
        },
        onProgress: ({ message }: Core.IncomingResponse) => {
          log.debug('Session is in progress', this.constructor.name);
          this.emit('progressUpdate', { message });
          onProgress();
        },
        onTrying: () => {
          log.debug('Trying to setup the session', this.constructor.name);
          onTrying();
        }
      },
      sessionDescriptionHandlerOptions: {
        constraints: {
          audio: true,
          video: false
        }
      },
      sessionDescriptionHandlerModifiers
    };
  }

  protected extractRemoteIdentity(): {
    phoneNumber: string;
    displayName: string;
  } {
    let phoneNumber: string = this.session.remoteIdentity.uri.user ?? '';
    let displayName: string = '';
    if (this.session.assertedIdentity) {
      phoneNumber = this.session.assertedIdentity.uri.user ?? '';
      displayName = this.session.assertedIdentity.displayName;
    }

    return { phoneNumber, displayName };
  }

  private async setHoldState(flag: boolean) {
    if (this.holdState === flag) {
      await this.reinvitePromise;
      return flag;
    }

    const modifiers = [];
    if (flag) {
      log.debug('Hold requested', this.constructor.name);
      if (this.session.sessionDescriptionHandler !== undefined) {
        modifiers.push(this.session.sessionDescriptionHandler?.holdModifier);
      }
    } else {
      log.debug('Unhold requested', this.constructor.name);
    }

    await this.reinvite(modifiers);

    this.holdState = flag;

    this.status = flag ? SessionStatus.ON_HOLD : SessionStatus.ACTIVE;
    this.emit('statusUpdate', { id: this.id, status: this.status });

    await this.reinvitePromise;
    return flag;
  }

  /**
   * Generic transfer function that either does a blind or attended
   * transfer. Which kind of transfer is done is dependent on the type of
   * `target` passed.
   *
   * In the case of a BLIND transfer, a string can be passed along with a
   * number.
   *
   * In the case of an ATTENDED transfer, a NEW call should be made. This NEW
   * session (a.k.a. InviteClientContext/InviteServerContext depending on
   * whether it is outbound or inbound) should then be passed to this function.
   *
   * @param {UserAgentSession | string} target - Target to transfer this session to.
   * @returns {Promise<boolean>} Promise that resolves when the transfer is made.
   */
  private async transfer(target: Core.URI | UserAgentSession): Promise<boolean> {
    return pTimeout(this.isTransferredPromise(target), 20000, () => {
      log.error('Could not transfer the call', this.constructor.name);
      return Promise.resolve(false);
    });
  }

  private async isTransferredPromise(target: Core.URI | UserAgentSession) {
    return new Promise<boolean>(resolve => {
      const referrer = new Referrer(this.session, target);

      referrer.refer({
        requestDelegate: {
          onAccept: () => {
            log.info('Transferred session is accepted!', this.constructor.name);

            resolve(true);
          },
          // Refer can be rejected with the following responses:
          // - 503: Service Unavailable (i.e. server can't handle one-legged transfers)
          // - 603: Declined
          onReject: () => {
            log.info('Transferred session is rejected!', this.constructor.name);
            resolve(false);
          },
          onNotify: () => ({}) // To make sure the requestDelegate type is complete.
        }
      });
    });
  }
}
