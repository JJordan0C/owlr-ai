import { createHash } from "node:crypto";
import { LineEdit } from "./patch";

interface Replacement { at: number; old: string; next: string; lines?: boolean }

// Offsets refer to the final document: earlier replacements are complete when
// a later one starts. Apply in reverse to reconstruct the initial frame.
function replacements(final: string, edits: LineEdit[]): Replacement[] {
    const starts = [0];
    for (let i = 0; i < final.length; i++) if (final[i] === "\n") starts.push(i + 1);
    return edits.map(edit => {
        const at = starts[edit.start] ?? final.length;
        const end = starts[edit.start + edit.inserted.length] ?? final.length;
        const next = final.slice(at, end);
        const newline = end < final.length || final.endsWith("\n");
        const old = edit.removed.length ? edit.removed.join("\n") + (newline ? "\n" : "") : "";
        return { at, old, next };
    });
}

function originalText(final: string, ops: Replacement[]) {
    const parts: string[] = [];
    let cursor = 0;
    for (const op of ops) {
        parts.push(final.slice(cursor, op.at), op.old);
        cursor = op.at + op.next.length;
    }
    parts.push(final.slice(cursor));
    return parts.join("");
}

// For one version of a file, two patches have the same effect if undoing them
// produces the same text. Diff producers can assign a blank line to either hunk.
export function codexEditKey(final: string, edits: LineEdit[], added: boolean, complete: boolean) {
    if (added) return "create";
    if (!complete || !edits.length) return undefined;
    return createHash("sha256").update(originalText(final, replacements(final, edits))).digest("hex");
}

function trimShared({ at, old, next }: Replacement): Replacement {
    const a = Array.from(old), b = Array.from(next);
    let front = 0, back = 0;
    while (front < a.length && front < b.length && a[front] === b[front]) { at += a[front].length; front++; }
    while (back < a.length - front && back < b.length - front && a[a.length - back - 1] === b[b.length - back - 1]) back++;
    // A snapshot can share indentation or a word with the line after a
    // whole-line insertion. Keep that prefix on the original line.
    const appendLine = front === a.length && b[front] === "\n";
    if (front + back === a.length && front && a[front - 1] !== "\n" && !appendLine) {
        const start = a.lastIndexOf("\n", front - 1) + 1;
        const end = start + b.length - a.length;
        const prefix = a.slice(start, front).join("");
        if (b[end - 1] === "\n" && b.slice(end, end + front - start).join("") === prefix) {
            at -= prefix.length;
            back += front - start;
            front = start;
        }
    }
    return { at, old: a.slice(front, a.length - back).join(""), next: b.slice(front, b.length - back).join("") };
}

// Trimming can shift a deleted block sideways ("1\na" instead of "a1\n"). When
// the same characters precede it, slide it back so that it starts a line.
function alignDeletion(final: string, op: Replacement): Replacement {
    if (op.next || !op.old.includes("\n")) return op;
    let { at, old } = op;
    while (at > 0 && final[at - 1] !== "\n" && final[at - 1] === old[old.length - 1]) {
        old = final[at - 1] + old.slice(0, -1);
        at--;
    }
    return at === 0 || final[at - 1] === "\n" ? { at, old, next: "" } : op;
}

// A deletion of whole lines: from a line start through a line break, or the
// trailing lines of a file that has no final newline.
function removesLines(final: string, { at, old, next }: Replacement) {
    if (next || !old.includes("\n")) return false;
    return (at === 0 || final[at - 1] === "\n") && old.endsWith("\n")
        || old.startsWith("\n") && old.length > 1 && at === final.length;
}

export class Replay {
    cursor: number;
    /** A block of whole lines that is shown selected, then removed by the next step. */
    selection?: { start: number; end: number };
    private index = 0;
    private erased = 0;
    private typed = 0;
    private lineBreakReady = false;

    private constructor(public text: string, private readonly ops: Replacement[]) {
        this.cursor = ops.length ? ops[0].at + ops[0].old.length : 0;
    }

    static create(final: string, edits: LineEdit[], added: boolean, complete: boolean, before?: string) {
        if (!added && !complete && before === undefined) return;
        let ops = added ? [{ at: 0, old: "", next: final }] : replacements(final, edits);
        let initial = originalText(final, ops);
        // The snapshot also preserves details a line diff may omit (e.g. the last newline).
        if (before !== undefined && before !== initial) {
            initial = before;
            ops = [{ at: 0, old: before, next: final }];
        }
        ops = ops.map(trimShared).filter(op => op.old || op.next)
            .map(op => alignDeletion(final, op))
            .map(op => ({ ...op, lines: removesLines(final, op) }));
        if (ops.length) return new Replay(initial, ops);
    }

    get done() { return this.index >= this.ops.length; }

    /** Steps left until the final text, close enough to pace the playback. */
    get remaining() {
        let steps = 0;
        for (let i = this.index; i < this.ops.length; i++) {
            const op = this.ops[i], current = i === this.index;
            steps += op.lines ? 2 : op.old.length - (current ? this.erased : 0);
            steps += op.next.length - (current ? this.typed : 0);
        }
        return steps;
    }

    step(characters: number) {
        while (characters-- > 0 && !this.done) {
            const op = this.ops[this.index];
            if (op.lines) {
                // Whole lines are not backspaced: select them first, so the caller
                // can show the selection, then delete it with the next step.
                const end = op.at + op.old.length;
                if (!this.selection) {
                    this.selection = { start: op.at, end };
                    this.cursor = end;
                    return;
                }
                this.text = this.text.slice(0, op.at) + this.text.slice(end);
                this.selection = undefined;
                this.erased = op.old.length;
                this.cursor = op.at;
            } else if (this.erased < op.old.length) {
                const end = op.at + op.old.length - this.erased;
                const width = /[\uDC00-\uDFFF]/.test(this.text[end - 1]) && end - op.at >= 2 ? 2 : 1;
                this.cursor = end - width;
                this.text = this.text.slice(0, this.cursor) + this.text.slice(end);
                this.erased += width;
            } else {
                const character = String.fromCodePoint(op.next.codePointAt(this.typed)!);
                const at = op.at + this.typed;
                // Open a line before typing against an existing suffix. When the
                // caret reaches that break, step across it instead of inserting it twice.
                const lineStart = this.typed === 0 || op.next[this.typed - 1] === "\n";
                if (lineStart && !this.lineBreakReady && character !== "\n" &&
                    at < this.text.length && this.text[at] !== "\n" && op.next.includes("\n", this.typed)) {
                    this.text = this.text.slice(0, at) + "\n" + this.text.slice(at);
                    this.lineBreakReady = true;
                    this.cursor = at;
                    continue;
                }
                if (character === "\n" && this.lineBreakReady) this.lineBreakReady = false;
                else this.text = this.text.slice(0, at) + character + this.text.slice(at);
                this.typed += character.length;
                this.cursor = at + character.length;
            }
            if (this.typed === op.next.length && this.erased === op.old.length) {
                this.index++; this.erased = 0; this.typed = 0;
            }
        }
    }
}
