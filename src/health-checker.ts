import pTimeout from 'p-timeout';
import { C, Core, URI } from 'sip.js';
import { UserAgent } from 'sip.js/lib/api/user-agent';
import { HealthCheckerOptions } from './types';

export class HealthChecker {
  private optionsTimeout?: ReturnType<typeof setTimeout>;
  private logger: Core.Logger;
  private options: HealthCheckerOptions;

  constructor(
    private userAgent: UserAgent,
    pOptions?: HealthCheckerOptions
  ) {
    this.logger = userAgent.userAgentCore.loggerFactory.getLogger('socket-health-checker');
    this.options = {
      noResponseTimeout: pOptions?.noResponseTimeout ?? 2000,
      sipOptionsInterval: pOptions?.sipOptionsInterval ?? 22000
    };
  }

  public stop(): void {
    clearTimeout(this.optionsTimeout);
  }

  /**
   * Start a periodic OPTIONS message to be sent to the sip server, if it
   * does not respond, our connection is probably broken.
   */
  public start(): Promise<unknown> {
    return pTimeout(
      new Promise<Core.IncomingResponse>((resolve, reject) => {
        clearTimeout(this.optionsTimeout);
        this.userAgent.userAgentCore.request(this.createOptionsMessage(), {
          onAccept: res => {
            resolve(res);
            this.optionsTimeout = setTimeout(() => {
              this.start();
            }, this.options.sipOptionsInterval);
          },
          onReject: response => {
            reject(response);
            this.logger.error(
              `Got ${response.message.statusCode} from OPTIONS message. ${response.message.body}`
            );
            this.optionsTimeout = setTimeout(() => {
              this.start();
            }, this.options.sipOptionsInterval);
          }
        });
      }),
      this.options.noResponseTimeout, // if there is no response after (default) 2 seconds, emit disconnected.
      () => {
        this.logger.error('No response after OPTIONS message to sip server.');
        clearTimeout(this.optionsTimeout);
        this.userAgent.transport.emit('disconnected');
      }
    );
  }

  private createOptionsMessage() {
    const settings = {
      params: {
        toUri: this.userAgent.configuration.uri,
        cseq: 1,
        fromUri: this.userAgent.userAgentCore.configuration.aor
      },
      registrar: undefined as URI | undefined
    };

    /* If no 'registrarServer' is set use the 'uri' value without user portion. */
    if (!settings.registrar) {
      let registrarServer: URI;
      if (typeof this.userAgent.configuration.uri === 'object') {
        registrarServer = this.userAgent.configuration.uri.clone();
        registrarServer.user = undefined;
      } else {
        registrarServer = this.userAgent.configuration.uri;
      }
      settings.registrar = registrarServer;
    }

    return this.userAgent.userAgentCore.makeOutgoingRequestMessage(
      C.OPTIONS,
      settings.registrar,
      settings.params.fromUri,
      settings.params.toUri ? settings.params.toUri : settings.registrar,
      settings.params
    );
  }
}
