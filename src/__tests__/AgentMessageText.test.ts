import {describe, expect, it} from "vitest";
import {AgentMessageTextStream, renderAgentMessageText} from "../agent-message-text/AgentMessageText";

const cwd = "/repo";
const heartbeat = (message: string) =>
    `<heartbeat>\n<automation_id>monitor</automation_id>\n<decision>NOTIFY</decision>\n<message>${message}</message>\n</heartbeat>`;

describe("agent message text", () => {
    it.each([
        ["citations before a heartbeat block", `See :codex-file-citation{path="a.txt"}.\n\n${heartbeat("Done.")}`, "See [a.txt](/repo/a.txt).\n\n"],
        ["a citation inside a heartbeat block", `Done.\n${heartbeat(':codex-file-citation{path="a.txt"}')}`, "Done.\n"],
        ["text after a heartbeat block", `${heartbeat("Done.")} :codex-file-citation{path="a.txt"}`, `${heartbeat("Done.")} [a.txt](/repo/a.txt)`],
    ])("streams %s at any split as a complete message renders", (_name, text, expected) => {
        expect(renderAgentMessageText(text, cwd)).toBe(expected);
        for (let split = 0; split <= text.length; split++) {
            const stream = new AgentMessageTextStream();
            const output = stream.push(text.slice(0, split), cwd) + stream.push(text.slice(split), cwd) + stream.flush(cwd);
            expect(output).toBe(expected);
        }
    });
});
