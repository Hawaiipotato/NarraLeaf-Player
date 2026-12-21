import { describe, expect, expectTypeOf, it } from "vitest";
import {
    PLAYER_HOST_API_VERSION,
    PLAYER_HOST_METHOD,
    type PlayerHostParams,
    type PlayerHostResult,
    type PlayerSaveOperation,
} from "./index.js";

describe("numbered write reconciliation", () => {
    it("keeps v1 unnumbered writes and full first-write receipts", () => {
        expect(PLAYER_HOST_API_VERSION).toBe(1);
        expect(PLAYER_HOST_METHOD.savesGetOperation).toBe("saves.getOperation");
        expectTypeOf({ id: "a", savedGame: {} }).toMatchTypeOf<PlayerHostParams<"saves.write">>();
        expectTypeOf({ key: " k ", value: false }).toMatchTypeOf<PlayerHostParams<"persistence.setValue">>();
        expectTypeOf<PlayerHostResult<"saves.write">>().toEqualTypeOf<{ written: true }>();
        expectTypeOf<PlayerHostResult<"persistence.setValue">>().toEqualTypeOf<null>();
        expectTypeOf<PlayerHostParams<"saves.getOperation">>().toEqualTypeOf<{ operationId: string }>();
        expectTypeOf<PlayerHostResult<"saves.getOperation">>().toEqualTypeOf<PlayerSaveOperation | null>();
        expectTypeOf({ operationId: "a", phase: "RETAINED", current: "changed", refusal: "conflict" } as const)
            .toMatchTypeOf<PlayerSaveOperation>();
    });

    it("uses one ID for status, close and acknowledgement", () => {
        expect(PLAYER_HOST_METHOD.savesGetWriteStatus).toBe("saves.getWriteStatus");
        expect(PLAYER_HOST_METHOD.savesCloseOperation).toBe("saves.closeOperation");
        expect(PLAYER_HOST_METHOD.savesAcknowledgeWrite).toBe("saves.acknowledgeWrite");
        type Id = { operationId: string };
        type Known = "pending" | "ended" | "closed";
        expectTypeOf<PlayerHostParams<"saves.getWriteStatus">>().toEqualTypeOf<Id>();
        expectTypeOf<PlayerHostParams<"saves.closeOperation">>().toEqualTypeOf<Id>();
        expectTypeOf<PlayerHostParams<"saves.acknowledgeWrite">>().toEqualTypeOf<Id>();
        expectTypeOf<PlayerHostResult<"saves.getWriteStatus">>().toEqualTypeOf<{
            operationId: string;
            state: "unseen" | Known;
        }>();
        expectTypeOf<PlayerHostResult<"saves.closeOperation">>().toEqualTypeOf<{
            operationId: string;
            state: Known;
        }>();
        expectTypeOf<PlayerHostResult<"saves.acknowledgeWrite">>().toEqualTypeOf<null>();
    });

    it("lists only the target and known state of each ID", () => {
        expect(PLAYER_HOST_METHOD.savesListPendingWrites).toBe("saves.listPendingWrites");
        expectTypeOf<PlayerHostParams<"saves.listPendingWrites">>().toEqualTypeOf<Record<string, never>>();
        type Row = PlayerHostResult<"saves.listPendingWrites">[number];
        expectTypeOf<keyof Row>().toEqualTypeOf<"operationId" | "kind" | "target" | "state">();
        expectTypeOf<Row["kind"]>().toEqualTypeOf<"slot" | "persistence">();
        expectTypeOf<Row["target"]>().toEqualTypeOf<string>();
        expectTypeOf<Row["state"]>().toEqualTypeOf<"pending" | "ended" | "closed">();
    });
});
