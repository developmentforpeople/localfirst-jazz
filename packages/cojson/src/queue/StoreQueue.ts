import { CorrectionCallback } from "../exports.js";
import { logger } from "../logger.js";
import { NewContentMessage } from "../sync.js";
import { LinkedList } from "./LinkedList.js";

type StoreQueueEntry = {
  data: NewContentMessage;
  correctionCallback: CorrectionCallback;
  // Pass-through only: the queue never invokes this itself, it's forwarded
  // to the processing callback which decides when (and whether) to call it.
  done?: () => void;
};

class StoreQueueManager {
  private backlog = new LinkedList<{
    queue: StoreQueue;
    callback: () => Promise<unknown>;
  }>();

  private processing = false;

  async schedule(queue: StoreQueue, callback: () => Promise<unknown>) {
    this.backlog.push({ queue, callback });

    if (this.processing) {
      return;
    }

    this.processing = true;

    while (this.backlog.head) {
      const entry = this.backlog.head;

      await entry.value.callback();

      this.backlog.shift();
    }

    this.processing = false;
  }
}

export class StoreQueue {
  static manager = new StoreQueueManager();

  private queue = new LinkedList<StoreQueueEntry>();
  closed = false;

  public push(
    data: NewContentMessage,
    correctionCallback: CorrectionCallback,
    done?: () => void,
  ) {
    if (this.closed) {
      return;
    }

    this.queue.push({ data, correctionCallback, done });
  }

  public pull() {
    return this.queue.shift();
  }

  /**
   * (DFP) The run that is storing this queue, until it has stored the last entry. `close()` hands
   * it out, so whoever closes knows when everything queued before is on disk.
   */
  private run: Promise<void> | undefined;

  get processing() {
    return this.run !== undefined;
  }

  processQueue(
    callback: (
      data: NewContentMessage,
      correctionCallback: CorrectionCallback,
      done?: () => void,
    ) => Promise<unknown>,
  ) {
    if (this.processing) {
      return;
    }

    let runEnded!: () => void;
    this.run = new Promise((resolve) => {
      runEnded = resolve;
    });

    return StoreQueue.manager.schedule(this, async () => {
      let entry: StoreQueueEntry | undefined;

      while ((entry = this.pull())) {
        const { data, correctionCallback, done } = entry;

        try {
          await callback(data, correctionCallback, done);
        } catch (err) {
          logger.error("Error processing message in store queue", { err });
        }
      }

      this.run = undefined;
      runEnded();
    });
  }

  /**
   * (DFP) Takes no more entries, and STORES THE ONES ALREADY QUEUED: the returned promise resolves
   * once the last of them is on disk. It used to throw them away, and a node shut down in the middle
   * of a long write (an import, a file in blocks) lost the tail of it.
   */
  close(): Promise<void> | undefined {
    this.closed = true;

    return this.run;
  }
}
