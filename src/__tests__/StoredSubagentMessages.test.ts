import {appendFile, mkdtemp, rename, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {zstdCompressSync} from "node:zlib";
import {afterEach, beforeEach, expect, it} from "vitest";
import {StoredSubagentMessages} from "../subagents/StoredSubagentMessages";

const row = (type: string, payload: object) => JSON.stringify({type, payload, timestamp: "2026-01-01T04:05:06.000Z"}) + "\n";
const owner = row("session_meta", {id: "worker"});
const header = "Message Type: MESSAGE\nTask name: /root/worker\nSender: /root\nPayload:\n";
const received = (id: string, text: string) => row("response_item", {
    type: "agent_message", id, author: "/root", recipient: "/root/worker",
    content: [{type: "input_text", text: header + text}], internal_chat_message_metadata_passthrough: {turn_id: "turn"},
});
const anchor = (id: string, thread = "worker") => row("event_msg", {
    type: "item_completed", turn_id: "turn", thread_id: thread, item: {type: "AgentMessage", id},
});
let directory: string;
let path: string;
beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "subagent-messages-"));
    path = join(directory, "rollout.jsonl");
});
afterEach(async () => { await rm(directory, {recursive: true, force: true}); });

it("keeps a partial live record across appends and places each delivery before its next item", async () => {
    const transcript = new StoredSubagentMessages("worker", path);
    const record = Buffer.from(received("message", "What's next? 🦊\nSecond line."));
    const split = record.indexOf(Buffer.from("🦊")) + 1;
    await writeFile(path, owner);
    await appendFile(path, record.subarray(0, split));
    await transcript.refresh();
    expect(transcript.before("answer", "turn")).toEqual([]);
    await appendFile(path, record.subarray(split));
    await transcript.refresh();
    expect(transcript.before("earlier", "turn", Date.parse("2026-01-01T04:05:05Z"))).toEqual([]);
    expect(transcript.before("answer", "turn").map(message => message.text)).toEqual(["What's next? 🦊\nSecond line."]);
    await appendFile(path, anchor("answer") + received("later", "Second task") + anchor("later-answer"));
    await transcript.refresh();
    expect(transcript.before("answer").map(message => message.id)).toEqual(["message"]);
    expect(transcript.before("later-answer").map(message => message.id)).toEqual(["later"]);
    await appendFile(path, received("unanswered", "Hold on") + row("event_msg", {type: "turn_aborted", turn_id: "turn"}));
    await transcript.refresh();
    expect(transcript.trailing.get("turn")?.map(message => message.id)).toEqual(["unanswered"]);
    expect(transcript.inTurn("turn").map(message => message.id)).toEqual(["message", "later", "unanswered"]);
});

it("uses the current thread's compressed rollout and ignores inherited anchors and ordinary lookalike text", async () => {
    const transcript = new StoredSubagentMessages("worker", path);
    await writeFile(path, owner + received("old", "Old") + anchor("removed"));
    await transcript.refresh();
    await rename(path, join(directory, "old"));
    const lookalike = row("response_item", {type: "message", role: "user", content: [{type: "input_text", text: header + "Human text"}]});
    const lines = owner + received("parent-message", "Inherited") + anchor("from-parent", "parent")
        + lookalike + anchor("ordinary") + received("current", "Current") + anchor("answer");
    await writeFile(path + ".zst", zstdCompressSync(lines));
    await transcript.refresh();
    for (const id of ["removed", "from-parent", "ordinary"]) expect(transcript.before(id)).toEqual([]);
    expect(transcript.inTurn("turn").map(message => message.id)).toEqual(["current"]);
    expect(transcript.before("answer").map(message => message.text)).toEqual(["Current"]);
    await writeFile(path, row("session_meta", {id: "other"}) + received("wrong-owner", "Wrong owner") + anchor("answer"));
    await transcript.refresh();
    expect(transcript.before("answer")).toEqual([]);
});
