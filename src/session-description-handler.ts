import { Web } from 'sip.js';
import { SessionDescriptionHandler } from 'sip.js';

import { audioContext } from './audio-context';
import { isPrivateIP } from './lib/utils';
import { log } from './logger';
import { InternalSession } from './session-media';
import { Session } from 'sip.js/lib/api/session';

export function stripPrivateIps(
  description: RTCSessionDescriptionInit
): Promise<RTCSessionDescriptionInit> {
  if (description.sdp === undefined) {
    return Promise.resolve(description);
  }
  const lines = description.sdp.split(/\r\n/);
  const filtered = lines.filter(line => {
    const m = /a=candidate:\d+ \d+ (?:udp|tcp) \d+ (\d+\.\d+\.\d+\.\d+)/i.exec(line);
    return !m || !isPrivateIP(m[1]);
  });
  description.sdp = filtered.join('\r\n');
  return Promise.resolve(description);
}

export function sessionDescriptionHandlerFactory(
  session: Session,
  options: unknown
): SessionDescriptionHandler {
  const sdh = Web.SessionDescriptionHandler.defaultFactory(session, options);

  const streams = {
    localStream: audioContext.createMediaStreamDestination(),
    remoteStream: new MediaStream()
  };

  const internalSession = session as InternalSession;
  internalSession.__streams = streams;

  sdh['getMediaStream'] = async () => {
    if (
      '__media' in session &&
      typeof session.__media === 'object' &&
      session.__media !== null &&
      'setInput' in session.__media &&
      typeof session.__media.setInput === 'function'
    ) {
      await session.__media.setInput();
    }

    return streams.localStream.stream;
  };

  sdh.on('addTrack', async (track: MediaStreamTrack) => {
    void track;

    if (!internalSession.sessionDescriptionHandler) {
      return;
    }

    const pc = internalSession.sessionDescriptionHandler.peerConnection;
    // eslint-disable-next-line prefer-rest-params
    log.debug('addTrack' + arguments, 'sessionDescriptionHandlerFactory');

    let remoteStream = new MediaStream();
    if (pc.getReceivers) {
      pc.getReceivers().forEach(receiver => {
        const rtrack = receiver.track;
        if (rtrack) {
          remoteStream.addTrack(rtrack);
        }
      });
    } else if ('getRemoteStreams' in pc && typeof pc.getRemoteStreams === 'function') {
      remoteStream = pc.getRemoteStreams()[0];
    }

    streams.remoteStream = remoteStream;
    if ('__media' in session && typeof session.__media === 'object' && session.__media !== null) {
      try {
        if ('setOutput' in session.__media && typeof session.__media.setOutput === 'function') {
          await session.__media.setOutput();
        }
      } catch (e) {
        log.error(e, 'sessionDescriptionHandlerFactory');
        if ('emit' in session.__media && typeof session.__media.emit === 'function') {
          session.__media.emit('mediaFailure');
        }
      }
    }
  });

  log.debug('Returning patched SDH for session' + session, 'sessionDescriptionHandlerFactory');
  return sdh;
}
