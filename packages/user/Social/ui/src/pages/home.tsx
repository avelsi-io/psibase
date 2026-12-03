import { Feed } from "@/components/feed";

export function HomePage() {
    return (
        <Feed
            // The phone top bar already says where you are, so the title is desktop only.
            header={
                <div className="hidden h-[53px] items-center px-4 lg:flex">
                    <h1 className="text-xl font-bold">Home</h1>
                </div>
            }
            emptyText="No posts yet. Open a thread and say something."
        />
    );
}
