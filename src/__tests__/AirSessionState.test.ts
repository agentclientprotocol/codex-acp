import {describe, expect, it, vi} from "vitest";
import type {ACPSessionConnection} from "../ACPSessionConnection";
import {AirSessionState, type AirBackgroundWork} from "../AirSessionState";

function reporter(update: (params: unknown) => Promise<void>, background: () => AirBackgroundWork[] = () => []) {
    return new AirSessionState({protocolVersion: 1, update} as unknown as ACPSessionConnection, background);
}

const stateOf = (update: unknown) =>
    (update as {_meta: {jetbrains: {air: {sessionState: unknown}}}})._meta.jetbrains.air.sessionState;

describe("AirSessionState", () => {
    it("sends the reports in the order of their causes while an earlier report is still on its way", async () => {
        const sent: unknown[] = [];
        let release!: () => void;
        const firstSend = new Promise<void>(resolve => { release = resolve; });
        const background: AirBackgroundWork[] = [{type: "shell", title: "sleep 12"}];
        const state = reporter(async update => {
            if (sent.length === 0) await firstSend;
            sent.push(stateOf(update));
        }, () => [...background]);

        void state.report("running");
        void state.report("idle");
        background.length = 0;
        const last = state.backgroundChanged();
        release();
        await last;

        // The idle report reads the background work when it is sent, so it has the list of that time.
        expect(sent).toEqual([{state: "running"}, {state: "idle", background: []}]);
    });

    it("sends a report again after its send failed, and goes on with the next reports", async () => {
        const update = vi.fn<(params: unknown) => Promise<void>>().mockRejectedValueOnce(new Error("connection is closed"));
        const state = reporter(update);

        await state.report("running");
        await state.report("running");
        await state.report("ended");

        expect(update.mock.calls.map(([params]) => stateOf(params))).toEqual([{state: "running"}, {state: "running"}, {state: "ended"}]);
    });
});
