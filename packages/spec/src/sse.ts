/** A decoded server-sent event, or an observable wire comment. */
export interface SseFrame {
  readonly event?: string;
  readonly id?: string;
  readonly retry?: number;
  readonly data: string;
  readonly isComment: boolean;
  readonly byteLength: number;
}

const utf8 = new TextEncoder();

/**
 * Feed text from a streaming UTF-8 decoder. CR is a line break immediately,
 * even across chunks. Only a blank line dispatches data, never EOF.
 * https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
 */
export class SseDecoder {
  private pending = "";
  private skipLf = false;
  private event?: string;
  private id?: string;
  private retry?: number;
  private data: string[] = [];
  private bytes = 0;

  *push(text: string): Generator<SseFrame> {
    if (!text) return;
    if (this.skipLf && text.startsWith("\n")) text = text.slice(1);
    this.skipLf = text.endsWith("\r");
    const lines = text.split(/\r\n?|\n/);
    lines[0] = this.pending + lines[0];
    this.pending = lines.pop()!;
    for (const line of lines) {
      if (line === "") {
        if (this.data.length) {
          yield {
            event: this.event,
            id: this.id,
            retry: this.retry,
            data: this.data.join("\n"),
            isComment: false,
            byteLength: this.bytes,
          };
        }
        this.event = undefined;
        this.retry = undefined;
        this.data = [];
        this.bytes = 0;
        continue;
      }
      const size = utf8.encode(line).byteLength;
      if (line.startsWith(":")) {
        yield { data: line.slice(1).trim(), isComment: true, byteLength: size };
        continue;
      }
      this.bytes += size;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") this.data.push(value);
      else if (field === "event") this.event = value;
      else if (field === "id" && !value.includes("\0")) this.id = value;
      else if (field === "retry" && /^\d+$/.test(value))
        this.retry = Number(value);
    }
  }
}
