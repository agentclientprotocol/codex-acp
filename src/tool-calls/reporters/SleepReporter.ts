import type {SleepItem} from "../../app-server";
import type {ToolFacts} from "../ToolFacts";

export class SleepReporter {
    static started({id, durationMs}: SleepItem): ToolFacts {
        const duration = durationMs % 1000 === 0 ? `${durationMs / 1000}s` : `${durationMs}ms`;
        return {
            toolCallId: id,
            report: "start",
            kind: "other",
            title: `Sleep ${duration}`,
            status: "in_progress",
            input: {durationMs},
        };
    }

    static completed(item: SleepItem): ToolFacts {
        return {toolCallId: item.id, report: "update", status: "completed"};
    }

    static history(item: SleepItem): ToolFacts {
        return {...SleepReporter.started(item), status: "completed"};
    }
}
