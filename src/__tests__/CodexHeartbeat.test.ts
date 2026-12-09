import {describe, expect, it} from "vitest";
import {HeartbeatBlockStream, stripHeartbeatBlock} from "../agent-message-text/CodexHeartbeat";

const block = [
    "<heartbeat>",
    "<automation_id>daily-work-monitor</automation_id>",
    "<decision>NOTIFY</decision>",
    "<message>Today's monitor is complete. No attention is needed from your side.</message>",
    "</heartbeat>",
].join("\n");

describe("stripHeartbeatBlock", () => {
    it.each([
        ["a block after the answer", `The saved monitor task found nothing new.\n\n${block}\n`, "The saved monitor task found nothing new.\n\n"],
        ["a block on one line", `Done. ${block.replaceAll("\n", " ")}`, "Done. "],
        ["a block without a message", "Done.\n<heartbeat><automation_id>m_1</automation_id>\n  <decision>DONT_NOTIFY</decision>\n</heartbeat>", "Done.\n"],
        ["a message that is only a block", block, ""],
    ])("drops %s", (_name, text, expected) => {
        expect(stripHeartbeatBlock(text)).toBe(expected);
    });

    it.each([
        ["text after the block", `${block}\n\nMore text.`],
        ["an unknown decision", block.replace("NOTIFY", "MAYBE")],
        ["a missing automation id", block.replace("daily-work-monitor", "")],
        ["an unclosed block", block.replace("</heartbeat>", "")],
        ["a block in a code fence", "```xml\n" + block + "\n```"],
        ["an oversized message", block.replace("Today's", "x".repeat(5000))],
    ])("keeps the text with %s", (_name, text) => {
        expect(stripHeartbeatBlock(text)).toBe(text);
    });
});

describe("HeartbeatBlockStream", () => {
    it("drops a block split across deltas at any point", () => {
        const text = `Use <heartbeat> to mark a run. Done.\n\n${block}\n`;
        for (let split = 0; split <= text.length; split++) {
            const stream = new HeartbeatBlockStream();
            const output = stream.push(text.slice(0, split)) + stream.push(text.slice(split)) + stream.flush();
            expect(output).toBe("Use <heartbeat> to mark a run. Done.\n\n");
        }
    });

    it("sends text that cannot become a block without waiting for the message to end", () => {
        const stream = new HeartbeatBlockStream();
        expect(stream.push("Use <heartbeat> to mark a run.")).toBe("Use <heartbeat> to mark a run.");
        expect(stream.push(" Done. <heart")).toBe(" Done. ");
        expect(stream.push("beat>\n<automation_id>")).toBe("");
        expect(stream.push("x</automation_id><decision>NOTE")).toBe("<heartbeat>\n<automation_id>x</automation_id><decision>NOTE");
        expect(stream.flush()).toBe("");
    });
});
