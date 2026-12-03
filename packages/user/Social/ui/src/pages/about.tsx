import { PageHeader } from "@/components/page-header";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
    return (
        <section className="border-b px-4 py-4">
            <h2 className="mb-2 text-xl font-bold">{title}</h2>
            <div className="flex flex-col gap-2 text-[15px] leading-6">{children}</div>
        </section>
    );
}

/** How auctions, bids, ads and tokens work. */
export function AboutPage() {
    return (
        <>
            <PageHeader title="About" subtitle="How auctions and ads work" back />
            <Section title="Every post is an auction">
                <p>
                    When you post, you pay the thread's posting fee. That becomes the post's
                    opening price, and you hold it. Replies are free and open at nothing.
                </p>
                <p>
                    Anyone can take a post from its holder by bidding the next price: 130% of
                    the current one. The holder they outbid gets 110% back, so being outbid
                    pays. The author gets 10% of every bid. You cannot outbid yourself.
                </p>
                <p>Trending ranks open auctions by their current price.</p>
            </Section>
            <Section title="The auction ends after a week">
                <p>
                    Bidding closes 7 days after the post was made. A bid in the last 10 minutes
                    pushes the end out to 10 minutes after it, so nobody can snipe the win.
                </p>
                <p>
                    Whoever holds the post when it closes wins its NFT. The NFT owns the post's
                    ad proceeds, and it can be sold or given away like any other. Finished
                    auctions show under All time, ranked by the price they went for.
                </p>
            </Section>
            <Section title="Ads pay the post's owner">
                <p>
                    Anyone can advertise on any post: open its ⋯ menu and choose Advertise. A
                    post shows one ad at a time, for an hour.
                </p>
                <p>
                    When the slot is free, a bid opens a one minute contest at the network ad
                    price. Anyone can outbid at 110%; the bidder they outbid gets their money
                    back, and the contest runs another minute. When a minute passes with no
                    outbid, the leading ad runs.
                </p>
                <p>
                    80% of the winning bid builds up for the post's NFT holder, who collects it
                    from the post. 10% goes to the author. So the longer a post draws ads, the
                    more its auction is worth winning.
                </p>
                <p>
                    The ad price rises when lots of people advertise and falls when few do,
                    which keeps the number of ads in check.
                </p>
            </Section>
            <Section title="Tokens">
                <p>
                    Fees, bids and ads are paid in the app's token. Refunds and your cut of
                    bids and ads land back in your wallet, ready to spend. Pick a Favor
                    currency at the top to see prices in it and pay with it, and cash out
                    from your wallet.
                </p>
                <p>
                    When someone outbids you, you get a notification with a button to bid
                    again.
                </p>
            </Section>
        </>
    );
}
