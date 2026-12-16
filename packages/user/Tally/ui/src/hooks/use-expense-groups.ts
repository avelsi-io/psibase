import {
    useInfiniteQuery,
    useMutation,
    useQuery,
    useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";

import { useInvalidateLedger } from "@/hooks/use-tally-mutations";
import { TALLY_SERVICE } from "@/lib/constants";
import { tallyAuthorized } from "@/lib/graphql";
import { tallyErrorMessage } from "@/lib/tally-errors";

import { getCurrentUser } from "@shared/hooks/use-current-user";
import { graphqlAuth } from "@shared/lib/graphql/graphql-auth";
import { supervisor } from "@shared/lib/supervisor";
import { toast } from "@shared/shadcn/ui/sonner";

const raw = z.string().regex(/^\d+$/);
const summary = z.object({
    id: z.number().int().positive(),
    name: z.string(),
    owner: z.string(),
    members: z.array(z.string()),

    finalized: z.boolean(),
    cancelled: z.boolean(),
});
const transfer = z.object({
    debtor: z.string(),
    creditor: z.string(),
    assetId: z.number().int(),
    amount: raw,
});
const detail = summary.extend({
    revision: z.number().int(),
    expenses: z.array(
        z.object({
            author: z.string(),
            payer: z.string(),
            memo: z.string(),
            assetId: z.number().int(),
            shares: z.array(raw),
        }),
    ),
    settlements: z.array(transfer),
    payments: z.array(
        transfer.extend({
            invoiceId: z.number().int().nullable(),
            remaining: raw.nullable(),
        }),
    ),
});
export type ExpenseGroup = z.infer<typeof detail>;
const fields = "id name owner members finalized cancelled";
const keys = (user: string) => ["tally", "expenseGroups", user];

export function useExpenseGroups(user: string) {
    return useInfiniteQuery({
        queryKey: [...keys(user), "list"],
        initialPageParam: 0,
        queryFn: async ({ pageParam }) => {
            const args = pageParam ? `(before: ${pageParam})` : "";
            const data = await graphqlAuth<{ expenseGroups: unknown }>(
                tallyAuthorized.authorized.graphql,
                `{ expenseGroups${args} { ${fields} expenseCount } }`,
            );
            return z
                .array(summary.extend({ expenseCount: z.number().int() }))
                .parse(data.expenseGroups)
                .filter((g) => g.members.includes(user));
        },
        getNextPageParam: (page) =>
            page.length === 20 ? page[19].id : undefined,
        refetchInterval: 30_000,
        gcTime: 0,
    });
}

export function useExpenseGroup(user: string, id: number) {
    return useQuery({
        queryKey: [...keys(user), id],
        queryFn: async () => {
            const data = await graphqlAuth<{ expenseGroup: unknown }>(
                tallyAuthorized.authorized.graphql,
                `{ expenseGroup(id: ${id}) { ${fields} revision
                    expenses { author payer memo assetId shares }
                    settlements { debtor creditor assetId amount }
                    payments { debtor creditor assetId amount invoiceId remaining }
                } }`,
            );
            const group = detail.nullable().parse(data.expenseGroup);
            return group?.id === id && group.members.includes(user)
                ? group
                : null;
        },
        refetchInterval: 15_000,
        gcTime: 0,
    });
}

type Action =
    | ["createGroup", string, string[]]
    | ["addExpense", number, number, string, string, number, string[]]
    | ["removeExpense", number, number, number]
    | ["editExpense", number, number, number, string, string, number, string[]]
    | ["settleGroup", number, number, number]
    | ["cancelGroup", number, number];

export function useGroupAction(user: string) {
    const qc = useQueryClient();
    const invalidate = useInvalidateLedger();
    const mutation = useMutation({
        mutationFn: async ([method, ...params]: Action) => {
            if (getCurrentUser(qc) !== user)
                throw new Error("Account changed. Review again.");
            await supervisor.functionCall({
                service: TALLY_SERVICE,
                intf: "api",
                method,
                params,
            });
        },
        onSuccess: (_, [method]) => {
            if (method === "createGroup" || method === "cancelGroup") return;
            invalidate();
            void qc.invalidateQueries({ queryKey: ["tally", "invoice", user] });
        },
        onError: (e: Error) => toast.error(tallyErrorMessage(e.message)),
        // A failed edit can mean someone changed the revision while we were reviewing.
        onSettled: () => qc.invalidateQueries({ queryKey: keys(user) }),
    });
    return {
        busy: mutation.isPending,
        run: (...action: Action) =>
            mutation.mutateAsync(action).then(
                () => true,
                () => false,
            ),
    };
}
