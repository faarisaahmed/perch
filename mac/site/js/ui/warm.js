// The meeting points (rendezvous brokers), connected while the sign-in screens are up, so pressing sign-in doesn't
// wait for them: connecting is a TLS handshake and an MQTT login each, about 150 ms to the owner's relay and 350 to
// 700 ms to the public brokers (measured from here, December 2026), and the hello could only go once one was in.
// The sign-in takes these connections over (take), less any broker it doesn't use, so a hello goes nowhere it
// wouldn't have gone before. Unused for WARM_FOR_MS, they are closed.
import { Rendezvous } from '../shared/rendezvous.js';

export const WARM_FOR_MS = 3 * 60 * 1000;

export class WarmRendezvous {
  constructor({ log = () => {}, make = brokers => new Rendezvous({ brokers, log }) } = {}) {
    this.make = make;
    this.rdv = null;
    this.timer = null;
  }

  // Connects to `brokers` (adding to what is already connected), for a sign-in soon.
  warm(brokers) {
    if (!brokers.length) return;
    if (this.rdv && !this.rdv.closed) {
      for (const url of brokers) this.rdv.addBroker(url);
    } else {
      this.rdv = this.make(brokers);
      this.rdv.start(10000).catch(() => {});
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), WARM_FOR_MS);
  }

  // The warm connections, for a sign-in through `brokers`: any other broker let go, any missing one added. Null when
  // there are none, or none of them got through (a fresh start then does no worse than before).
  take(brokers) {
    const rdv = this.rdv;
    this.rdv = null;
    clearTimeout(this.timer);
    if (!rdv || rdv.closed) return null;
    if (!rdv.connectedCount) { rdv.close(); return null; }
    for (const url of [...rdv.brokers]) if (!brokers.includes(url)) rdv.removeBroker(url);
    for (const url of brokers) rdv.addBroker(url);
    return rdv;
  }

  close() {
    clearTimeout(this.timer);
    this.rdv?.close();
    this.rdv = null;
  }
}
