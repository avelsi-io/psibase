import { Plus } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { usePriceLabel } from "@/components/price";
import { usePaidAction } from "@/hooks/use-pay";
import { useConfig } from "@/hooks/use-social";
import { social } from "@/lib/plugin";

import { useCurrentUser } from "@shared/hooks/use-current-user";
import { Button } from "@shared/shadcn/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@shared/shadcn/ui/dialog";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";
import { Textarea } from "@shared/shadcn/ui/textarea";

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,17}$/;

type NewThread = { name: string; title: string; description: string };

export function CreateThreadDialog() {
    const [open, setOpen] = useState(false);
    const [form, setForm] = useState<NewThread>({ name: "", title: "", description: "" });
    const navigate = useNavigate();
    const { data: user } = useCurrentUser();
    const { data: config } = useConfig();
    const label = usePriceLabel();
    const create = usePaidAction<NewThread>({
        run: (t, amount, favor) =>
            social.createThread(t.name, t.title, t.description, amount, favor),
        loading: "Creating thread",
        success: "Thread created",
        onSuccess: () => {
            setOpen(false);
            navigate(`/t/${form.name}`);
            setForm({ name: "", title: "", description: "" });
        },
    });

    const nameOk = NAME_PATTERN.test(form.name);
    const titleOk = form.title.trim().length > 0 && new TextEncoder().encode(form.title).length <= 80;
    const descriptionOk = new TextEncoder().encode(form.description).length <= 280;
    const fee = config?.threadFee;

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
                <Button disabled={!user} className="rounded-full font-bold">
                    <Plus />
                    New thread
                </Button>
            </DialogTrigger>
            <DialogContent>
                <form
                    className="flex flex-col gap-4"
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (!nameOk || !titleOk || !descriptionOk || fee === undefined) return;
                        create.mutate({ args: form, raw: fee });
                    }}
                >
                    <DialogHeader>
                        <DialogTitle>New thread</DialogTitle>
                        <DialogDescription>
                            Anyone can post in it. Creating it costs{" "}
                            {fee === undefined ? "…" : label(fee)}.
                        </DialogDescription>
                    </DialogHeader>
                    <div className="flex flex-col gap-2">
                        <Label htmlFor="thread-name">Name</Label>
                        <Input
                            id="thread-name"
                            value={form.name}
                            placeholder="cats"
                            onChange={(e) =>
                                setForm({ ...form, name: e.target.value.toLowerCase() })
                            }
                        />
                        <p className="text-muted-foreground text-sm">
                            Up to 18 characters: a-z, 0-9 and -, starting with a letter.
                        </p>
                    </div>
                    <div className="flex flex-col gap-2">
                        <Label htmlFor="thread-title">Title</Label>
                        <Input
                            id="thread-title"
                            value={form.title}
                            placeholder="Cats"
                            onChange={(e) => setForm({ ...form, title: e.target.value })}
                        />
                    </div>
                    <div className="flex flex-col gap-2">
                        <Label htmlFor="thread-description">Description</Label>
                        <Textarea
                            id="thread-description"
                            value={form.description}
                            onChange={(e) => setForm({ ...form, description: e.target.value })}
                        />
                    </div>
                    <DialogFooter>
                        <Button
                            type="submit"
                            disabled={!nameOk || !titleOk || !descriptionOk || create.isPending}
                        >
                            Create
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
