import type { RawCoID, SessionID } from "../ids.js";
import {
  cloneKnownState,
  combineKnownStates,
  CoValueKnownState,
  emptyKnownState,
} from "../knownState.js";
import type { NewContentMessage, PeerID, SessionNewContent } from "../sync.js";

export class PeerKnownState {
  readonly id: RawCoID;
  readonly peerId: PeerID;
  private knownState: CoValueKnownState;
  private optimisticKnownState?: CoValueKnownState;

  constructor(id: RawCoID, peerId: PeerID) {
    this.id = id;
    this.peerId = peerId;
    this.knownState = emptyKnownState(id);
  }

  cloneWithoutOptimistic() {
    const clone = new PeerKnownState(this.id, this.peerId);
    clone.set(this.knownState);
    return clone;
  }

  updateHeader(header: boolean) {
    this.knownState.header = header;

    if (this.optimisticKnownState) {
      this.optimisticKnownState.header = header;
    }
  }

  combineWith(value: CoValueKnownState) {
    combineKnownStates(this.knownState, value);

    if (this.optimisticKnownState) {
      combineKnownStates(this.optimisticKnownState, value);
    }
  }

  combineOptimisticWith(value: CoValueKnownState) {
    if (!this.optimisticKnownState) {
      this.optimisticKnownState = cloneKnownState(this.knownState);
    }

    combineKnownStates(this.optimisticKnownState, value);
  }

  /**
   * (DFP) The transport could not deliver `content`: the peer may have none of it. What the
   * optimistic state took for sent goes back to where that message started — never below what the
   * peer confirmed, which it has whatever happened to this message.
   */
  rollbackOptimistic(content: NewContentMessage) {
    const optimistic = this.optimisticKnownState;
    if (!optimistic) return;

    for (const [sessionID, session] of Object.entries(content.new) as [
      SessionID,
      SessionNewContent,
    ][]) {
      const confirmed = this.knownState.sessions[sessionID] ?? 0;
      const target = Math.max(confirmed, session.after);
      if (target >= (optimistic.sessions[sessionID] ?? 0)) continue;
      if (target === 0) delete optimistic.sessions[sessionID];
      else optimistic.sessions[sessionID] = target;
    }

    if (content.header && !this.knownState.header) optimistic.header = false;
  }

  /**
   * Aligns the CoValue known state with the defined payload
   */
  set(payload: CoValueKnownState | "empty") {
    if (payload === "empty") {
      this.knownState.header = false;
      this.knownState.sessions = {};
    } else {
      this.knownState.header = payload.header;
      this.knownState.sessions = { ...payload.sessions };
    }

    this.optimisticKnownState = undefined;
  }

  value() {
    return this.knownState;
  }

  optimisticValue() {
    return this.optimisticKnownState ?? this.knownState;
  }
}
