//! Social: global threads of posts and replies, ranked by a bidding ladder.
//!
//! Every post and reply has a current price and holder. A bid pays exactly
//! 130% of the current price: 110% goes back to the previous holder, 10% to
//! the item's author, and the rest is a platform fee. The bidder becomes the
//! holder. A holder cannot outbid themselves.
//!
//! Platform fees (thread and posting fees, and the rest of each bid) go to the
//! fee account the social account sets. Until one is set they are burned.
//!
//! Each thread has a DiffAdjust rate limiter that sets its posting fee for
//! root posts. The fee starts at 0 and only rises when a thread gets more than
//! its weekly target of posts. The social account can set a thread's minimum
//! fee, which the fee never decays below. The fee a post paid is its opening
//! price, and its author the first holder.
//!
//! Replies are free. A reply opens at price 0 with its author as holder, and
//! its first bid is the thread's reply bid, set by the social account. That
//! bid is a platform fee, like a posting fee, and the ladder runs from there.

#[psibase::service_tables]
pub mod tables {
    use async_graphql::{ComplexObject, SimpleObject};
    use psibase::{AccountNumber, Memo, Pack, ServiceWrapper, TimePointSec, ToSchema, Unpack};
    use serde::{Deserialize, Serialize};

    #[table(name = "ConfigTable", index = 0)]
    #[derive(Default, Pack, Unpack, ToSchema, SimpleObject, Serialize, Deserialize, Debug)]
    pub struct Config {
        /// The token every fee and bid is paid in. Set once by the service.
        pub token_id: Option<u32>,
        /// Raw units charged to create a thread.
        pub thread_fee: u64,saq
        pub last_post_id: u64,
        /// Where platform fees go. None burns them. Optional so a config saved
        /// before it existed still decodes.
        pub fee_to: Option<AccountNumber>,
        /// DiffAdjust rate limiter that prices opening an ad contest. Created
        /// on first use.
        pub ad_nft: Option<u32>,
    }

    impl Config {
        #[primary_key]
        fn pk(&self) {}
    }

    #[table(name = "ThreadTable", index = 1)]
    #[derive(Default, Pack, Unpack, ToSchema, SimpleObject, Serialize, Deserialize, Debug)]
    pub struct Thread {
        /// Account-shaped name, unique across the network. Not a chain account.
        #[primary_key]
        pub name: AccountNumber,
        pub title: Memo,
        pub description: String,
        pub creator: AccountNumber,
        /// DiffAdjust rate limiter that prices root posts in this thread.
        pub fee_nft: u32,
        pub post_count: u64,
        pub created_at: TimePointSec,
        /// Raw units the first bid on a reply pays. Set by the social account.
        /// None (or 0) starts the ladder at 1 raw unit. Optional so threads
        /// saved before it existed still decode.
        pub reply_bid: Option<u64>,
    }

    #[table(name = "PostTable", index = 2)]
    #[derive(Default, Pack, Unpack, ToSchema, SimpleObject, Serialize, Deserialize, Debug)]
    #[graphql(complex)]
    pub struct Post {
        #[primary_key]
        pub id: u64,
        pub thread: AccountNumber,
        /// The post this replies to, or 0 for a root post.
        pub parent: u64,
        pub author: AccountNumber,
        pub body: String,
        pub created_at: TimePointSec,
        /// Raw units the current holder paid.
        pub price: u64,
        pub holder: AccountNumber,
        pub bids: u32,
        pub replies: u32,
        /// When bidding closes. A bid in the last 10 minutes moves it to 10
        /// minutes after that bid. None on posts saved before auctions: they
        /// close 7 days after `created_at`.
        pub ends_at: Option<TimePointSec>,
        /// The NFT that owns the post, minted for the final holder once the
        /// auction is settled.
        pub nft_id: Option<u32>,
    }

    // Rank keys end in (price, id), so the end of a range is the highest price
    // and, at equal prices, the newest post. Queries read from the end.
    impl Post {
        /// Root posts (parent 0) and the replies to each post, by price.
        #[secondary_key(1)]
        fn by_parent_rank(&self) -> (u64, u64, u64) {
            (self.parent, self.price, self.id)
        }

        /// Root posts and replies, by id.
        #[secondary_key(2)]
        fn by_parent_new(&self) -> (u64, u64) {
            (self.parent, self.id)
        }

        /// One thread's root posts, by price.
        #[secondary_key(3)]
        fn by_thread_rank(&self) -> (AccountNumber, u64, u64, u64) {
            (self.thread, self.parent, self.price, self.id)
        }

        /// One thread's root posts, by id.
        #[secondary_key(4)]
        fn by_thread_new(&self) -> (AccountNumber, u64, u64) {
            (self.thread, self.parent, self.id)
        }
    }

    /// When each post's auction closes, so the posts still taking bids can be
    /// found by range. A table of its own because an existing table's indexes
    /// cannot change. Kept in step with `Post::ends_at`.
    #[table(name = "ClosingTable", index = 5)]
    #[derive(Default, Pack, Unpack, ToSchema, Serialize, Deserialize, Debug)]
    pub struct Closing {
        pub parent: u64,
        pub ends_at: TimePointSec,
        pub post_id: u64,
        pub thread: AccountNumber,
    }

    impl Closing {
        /// Root posts and replies, by close time.
        #[primary_key]
        fn pk(&self) -> (u64, TimePointSec, u64) {
            (self.parent, self.ends_at, self.post_id)
        }

        /// One thread's root posts and replies, by close time.
        #[secondary_key(1)]
        fn by_thread(&self) -> (AccountNumber, u64, TimePointSec, u64) {
            (self.thread, self.parent, self.ends_at, self.post_id)
        }
    }

    #[ComplexObject]
    impl Post {
        /// Raw units the next bid must pay. Null once the auction has closed
        /// or the price is too high to bid on again.
        async fn next_bid(&self) -> Option<u64> {
            use psibase::Table;
            if !self.is_open() {
                return None;
            }
            let reply_bid = if self.is_unbid_reply() {
                ThreadTable::with_service(crate::Wrapper::SERVICE)
                    .get_index_pk()
                    .get(&self.thread)
                    .and_then(|t| t.reply_bid)
                    .unwrap_or(0)
            } else {
                0
            };
            crate::next_bid(self, reply_bid).map(|split| split.paid)
        }

        /// When bidding closes, including any extensions.
        async fn auction_ends_at(&self) -> TimePointSec {
            self.closes_at()
        }

        /// Whether the post still takes bids.
        async fn auction_open(&self) -> bool {
            self.is_open()
        }

        /// Who holds the post's NFT, once the auction is settled. Null before.
        async fn owner(&self) -> Option<AccountNumber> {
            let nft = self.nft_id?;
            psibase::services::nft::Wrapper::call()
                .getNft(nft)
                .map(|n| n.owner)
        }

        /// The post's ad slot: a contest, a live ad, or the last one that ran.
        async fn ad(&self) -> Option<AdView> {
            use psibase::Table;
            AdTable::with_service(crate::Wrapper::SERVICE)
                .get_index_pk()
                .get(&self.id)
                .map(|ad| AdView::new(&ad, crate::now()))
        }

        /// Raw units of ad proceeds the NFT holder can collect, including an ad
        /// whose contest has closed but whose split has not been paid yet.
        async fn earned(&self) -> u64 {
            crate::Wrapper::call().earned(self.id)
        }
    }

    impl Post {
        /// When bidding closes, including any extensions.
        pub fn closes_at(&self) -> TimePointSec {
            self.ends_at.unwrap_or(TimePointSec {
                seconds: self.created_at.seconds + crate::AUCTION_SECONDS,
            })
        }

        pub fn is_open(&self) -> bool {
            crate::now() < self.closes_at()
        }

        /// The Tokens sub-account of social that holds this post's ad
        /// proceeds until its NFT holder collects them.
        pub fn proceeds_key(&self) -> String {
            format!("post-{}", self.id)
        }
        /// A reply nobody has bid on yet. It is free, so its first bid is the
        /// thread's reply bid instead of the 130% ladder.
        pub fn is_unbid_reply(&self) -> bool {
            self.parent != 0 && self.bids == 0
        }
    }

    /// A post's ad slot. One per post. The latest bid opens or extends a one
    /// minute contest; once a minute passes with no outbid, the ad runs for an
    /// hour, and then the slot is free again.
    #[table(name = "AdTable", index = 4)]
    #[derive(Default, Pack, Unpack, ToSchema, Serialize, Deserialize, Debug, Clone)]
    pub struct Ad {
        #[primary_key]
        pub post_id: u64,
        pub advertiser: AccountNumber,
        pub text: String,
        pub link: Option<String>,
        /// Raw units the advertiser paid.
        pub bid: u64,
        pub bid_at: TimePointSec,
        /// Whether the bid has been split: 80% to the post, 10% to the author,
        /// 10% to the platform. Happens once the contest closes, the next time
        /// the slot is touched.
        pub settled: bool,
    }

    impl Ad {
        pub fn contest_ends(&self) -> TimePointSec {
            TimePointSec {
                seconds: self.bid_at.seconds + crate::AD_CONTEST_SECONDS,
            }
        }

        pub fn live_until(&self) -> TimePointSec {
            TimePointSec {
                seconds: self.contest_ends().seconds + crate::AD_SECONDS,
            }
        }
    }

    #[derive(async_graphql::Enum, Copy, Clone, Eq, PartialEq, Debug)]
    pub enum AdState {
        /// Bidding for the slot is open. Anyone can outbid at 110%.
        Contest,
        /// The winning ad is running.
        Live,
        /// The ad has run its hour. The slot is free.
        Expired,
    }

    #[derive(SimpleObject)]
    pub struct AdView {
        pub advertiser: AccountNumber,
        pub text: String,
        pub link: Option<String>,
        pub bid: u64,
        pub state: AdState,
        pub contest_ends_at: TimePointSec,
        pub live_until: TimePointSec,
        /// Raw units the next outbid pays, during a contest.
        pub next_bid: Option<u64>,
    }

    impl AdView {
        pub fn new(ad: &Ad, now: TimePointSec) -> Self {
            let state = if now < ad.contest_ends() {
                AdState::Contest
            } else if now < ad.live_until() {
                AdState::Live
            } else {
                AdState::Expired
            };
            Self {
                advertiser: ad.advertiser,
                text: ad.text.clone(),
                link: ad.link.clone(),
                bid: ad.bid,
                state,
                contest_ends_at: ad.contest_ends(),
                live_until: ad.live_until(),
                next_bid: (state == AdState::Contest)
                    .then(|| crate::next_ad_bid(ad.bid))
                    .flatten(),
            }
        }
    }

    /// A Favor payment opened by `favor_start` and not yet used. Exists only
    /// inside the transaction that opened it.
    #[table(name = "FavorPayTable", index = 3)]
    #[derive(Default, Pack, Unpack, ToSchema, Serialize, Deserialize, Debug)]
    pub struct FavorPay {
        #[primary_key]
        pub payer: AccountNumber,
        /// Favor's credit to social when the payment opened.
        pub before: u64,
    }
}

#[cfg(test)]
mod tests;

use psibase::services::accounts::Wrapper as Accounts;
use psibase::services::diff_adjust::Wrapper as Diff;
use psibase::services::nft::Wrapper as Nft;
use psibase::services::tokens::Wrapper as Tokens;
use psibase::services::transact::Wrapper as Transact;
use psibase::{account, AccountNumber, ServiceWrapper, Table, TimePointSec};
use tables::{
    Ad, AdTable, Closing, ClosingTable, Config, ConfigTable, FavorPay, FavorPayTable, Post,
    PostTable, Thread, ThreadTable,
};

const PPM: u64 = 1_000_000;
/// A bid pays 130% of the current price.
const NEXT_PPM: u64 = 1_300_000;
/// The previous holder gets back 110% of what they paid.
const RETURN_PPM: u64 = 1_100_000;
/// The author gets 10% of the previous price.
const AUTHOR_PPM: u64 = 100_000;

pub const MAX_BODY: usize = 1_000;
pub const MAX_DESCRIPTION: usize = 280;

const WEEK: u32 = 7 * 86_400;
/// Posts a week a thread can take before its posting fee climbs.
const POST_TARGET: u32 = 350;
const FEE_INCREASE_PPM: u32 = 100_000;
const FEE_DECREASE_PPM: u32 = 50_000;

/// A post takes bids for 7 days after it is made.
pub const AUCTION_SECONDS: i64 = 7 * 86_400;
/// A bid this close to the end pushes the end to this long after the bid.
pub const AUCTION_EXTENSION_SECONDS: i64 = 10 * 60;

/// An ad contest closes a minute after its last bid.
pub const AD_CONTEST_SECONDS: i64 = 60;
/// The winning ad then runs for an hour.
pub const AD_SECONDS: i64 = 60 * 60;
/// An outbid in an ad contest pays 110% of the current bid.
const AD_OUTBID_PPM: u64 = 1_100_000;
/// Ad contests opened per hour, network-wide, before the opening price rises.
pub const AD_TARGET_PER_HOUR: u32 = 10;
const AD_WINDOW_SECONDS: u32 = 60 * 60;
/// Where a winning ad's bid goes: the post's NFT holder, the author, and the
/// platform takes the rest.
const AD_HOLDER_PPM: u64 = 800_000;
const AD_AUTHOR_PPM: u64 = 100_000;

pub const MAX_AD_TEXT: usize = 140;
pub const MAX_AD_LINK: usize = 200;

/// Favor pays out tokens it sells through `path_cash` by crediting them. A
/// payment made through Favor arrives as Favor's credit to this service.
pub const FAVOR: AccountNumber = account!("favor");

fn of_ppm(amount: u128, ppm: u64) -> u128 {
    amount * ppm as u128 / PPM as u128
}

/// The next bid on an item at `price`, and where its tokens go.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub struct BidSplit {
    /// 130% of the price, and always at least 1 raw unit more.
    pub paid: u64,
    /// 110% of the price, to the previous holder.
    pub refund: u64,
    /// 10% of the price, to the author.
    pub author: u64,
    /// The rest, including rounding dust: a platform fee.
    pub platform: u64,
}

/// The next bid on an item at `price`. `None` once that bid would not fit in
/// a u64, which ends bidding on the item.
/// The split of `post`'s next bid. A reply is free, so it has no price for a
/// 130% bid to build on: its first bid pays `reply_bid` (at least 1 raw
/// unit), and all of it is a platform fee, as a root post's fee is. After
/// that the ladder applies.
pub fn next_bid(post: &tables::Post, reply_bid: u64) -> Option<BidSplit> {
    if post.is_unbid_reply() {
        let paid = reply_bid.max(1);
        return Some(BidSplit {
            paid,
            refund: 0,
            author: 0,
            platform: paid,
        });
    }
    bid_split(post.price)
}

pub fn bid_split(price: u64) -> Option<BidSplit> {
    let price = price as u128;
    let paid = of_ppm(price, NEXT_PPM).max(price + 1);
    let refund = of_ppm(price, RETURN_PPM);
    let author = of_ppm(price, AUTHOR_PPM);
    let platform = paid.checked_sub(refund + author)?;
    Some(BidSplit {
        paid: u64::try_from(paid).ok()?,
        refund: u64::try_from(refund).ok()?,
        author: u64::try_from(author).ok()?,
        platform: u64::try_from(platform).ok()?,
    })
}

/// What outbidding an ad contest at `bid` pays: 110%, and always at least 1
/// raw unit more. `None` once that would not fit in a u64.
pub fn next_ad_bid(bid: u64) -> Option<u64> {
    let bid = bid as u128;
    u64::try_from(of_ppm(bid, AD_OUTBID_PPM).max(bid + 1)).ok()
}

/// A winning ad's bid split: (NFT holder, author, platform).
pub fn ad_split(bid: u64) -> (u64, u64, u64) {
    let holder = of_ppm(bid as u128, AD_HOLDER_PPM) as u64;
    let author = of_ppm(bid as u128, AD_AUTHOR_PPM) as u64;
    (holder, author, bid - holder - author)
}

fn now() -> TimePointSec {
    Transact::call().currentBlock().time.seconds()
}

fn config() -> Config {
    ConfigTable::read()
        .get_index_pk()
        .get(&())
        .unwrap_or_default()
}

fn save_config(row: &Config) {
    ConfigTable::read_write().put(row).unwrap();
}

fn token() -> u32 {
    config()
        .token_id
        .expect("the social token has not been set")
}

fn get_thread(name: AccountNumber) -> Thread {
    ThreadTable::read()
        .get_index_pk()
        .get(&name)
        .expect("thread does not exist")
}

fn get_post(id: u64) -> Post {
    PostTable::read()
        .get_index_pk()
        .get(&id)
        .expect("post does not exist")
}

/// What this service has credited `user` and they have not accepted yet.
fn owed_to(token: u32, user: AccountNumber) -> u64 {
    Tokens::call()
        .getSharedBal(token, service::SERVICE, user)
        .value
}

fn favor_credit(token: u32) -> u64 {
    Tokens::call()
        .getSharedBal(token, FAVOR, service::SERVICE)
        .value
}

/// The tokens Favor delivered for `payer` since their `favor_start` in this
/// transaction. Closes the payment.
fn take_favor_delivery(token: u32, payer: AccountNumber) -> u64 {
    let table = FavorPayTable::read_write();
    let open = table
        .get_index_pk()
        .get(&payer)
        .expect("call favor_start before the Favor payment");
    table.remove(&open);
    // favor_start allows one open payment at a time, so the table is now empty.
    Transact::call().setWork(false);
    // Only this service debits Favor's credit to it, so it cannot have shrunk.
    favor_credit(token) - open.before
}

/// Takes `amount` raw units from `payer` for a fee or bid.
///
/// Without Favor, `payer`'s credit to this service pays first, and what this
/// service owes `payer` (refunds and author cuts they have not accepted) pays
/// the rest. Credit above `amount` is rejected back to them.
///
/// With Favor, `favor_start` and then Favor's `path_cash` ran earlier in this
/// transaction. Only what that `path_cash` delivered counts. Anything above
/// `amount` is credited to `payer`. Favor credit left by other transactions is
/// never touched.
fn take_payment(token: u32, payer: AccountNumber, amount: u64, via_favor: bool) {
    if via_favor {
        let delivered = take_favor_delivery(token, payer);
        assert!(
            delivered >= amount,
            "Favor delivered {delivered} raw units but {amount} are needed",
        );
        if delivered > 0 {
            Tokens::call().debit(token, FAVOR, delivered.into(), "Social".into());
        }
        if delivered > amount {
            Tokens::call().credit(token, payer, (delivered - amount).into(), "Change".into());
        }
    } else {
        let credited = Tokens::call()
            .getSharedBal(token, payer, service::SERVICE)
            .value;
        let from_owed = amount.saturating_sub(credited);
        if from_owed > 0 {
            let owed = owed_to(token, payer);
            assert!(
                owed >= from_owed,
                "payment is {credited} raw units plus {owed} social owes you, but {amount} are needed",
            );
            Tokens::call().uncredit(token, payer, from_owed.into(), "Paid from your credit".into());
        }
        let from_credit = amount - from_owed;
        if from_credit > 0 {
            Tokens::call().debit(token, payer, from_credit.into(), "Social".into());
        }
        if credited > from_credit {
            Tokens::call().reject(token, payer, "Change".into());
        }
    }
}

fn pay(token: u32, to: AccountNumber, amount: u64, memo: &str) {
    if amount > 0 {
        Tokens::call().credit(token, to, amount.into(), memo.into());
    }
}

/// Pays a platform fee to the fee account, or burns it if none is set.
fn platform_fee(token: u32, amount: u64, memo: &str) {
    if amount == 0 {
        return;
    }
    match config().fee_to {
        Some(to) => pay(token, to, amount, memo),
        None => Tokens::call().burn(token, amount.into(), memo.into()),
    }
}

fn check_body(body: &str) {
    assert!(!body.trim().is_empty(), "post is empty");
    assert!(
        body.len() <= MAX_BODY,
        "post is longer than {MAX_BODY} bytes"
    );
}

/// Adds a post. A root post pays `fee`, already taken by the caller; a reply
/// passes 0.
fn add_post(thread: AccountNumber, parent: u64, body: String, fee: u64) -> u64 {
    let author = psibase::get_sender();
    check_body(&body);
    let mut thread_row = get_thread(thread);

    if parent != 0 {
        let mut parent_row = get_post(parent);
        assert!(parent_row.thread == thread, "parent is in another thread");
        parent_row.replies += 1;
        PostTable::read_write().put(&parent_row).unwrap();
    }
    thread_row.post_count += 1;
    ThreadTable::read_write().put(&thread_row).unwrap();

    let mut cfg = config();
    cfg.last_post_id += 1;
    let id = cfg.last_post_id;
    save_config(&cfg);

    let created_at = now();
    let ends_at = TimePointSec {
        seconds: created_at.seconds + AUCTION_SECONDS,
    };
    set_closing(id, thread, parent, None, ends_at);
    PostTable::read_write()
        .put(&Post {
            id,
            thread,
            parent,
            author,
            body,
            created_at,
            price: fee,
            holder: author,
            bids: 0,
            replies: 0,
            ends_at: Some(ends_at),
            nft_id: None,
        })
        .unwrap();
    service::Wrapper::emit()
        .history()
        .posted(id, thread, parent, author, fee);
    id
}


/// Moves a post's row in the close-time table from `old` to `new`.
fn set_closing(
    post_id: u64,
    thread: AccountNumber,
    parent: u64,
    old: Option<TimePointSec>,
    new: TimePointSec,
) {
    let table = ClosingTable::read_write();
    if let Some(old) = old {
        table.erase(&(parent, old, post_id));
    }
    table
        .put(&Closing {
            parent,
            ends_at: new,
            post_id,
            thread,
        })
        .unwrap();
}

/// The ad price limiter, created the first time it is needed: starts at 0,
/// targets `AD_TARGET_PER_HOUR` contests an hour, rises 10% when over and
/// falls 5% for each hour under, down to the minimum.
fn ad_limiter() -> u32 {
    let mut cfg = config();
    if let Some(nft) = cfg.ad_nft {
        return nft;
    }
    let nft = Diff::call().create(
        0,
        AD_WINDOW_SECONDS,
        AD_TARGET_PER_HOUR,
        AD_TARGET_PER_HOUR,
        0,
        FEE_INCREASE_PPM,
        FEE_DECREASE_PPM,
    );
    Nft::call().debit(nft, "Ad price".into());
    cfg.ad_nft = Some(nft);
    save_config(&cfg);
    nft
}

fn check_ad(text: &str, link: &Option<String>) {
    assert!(!text.trim().is_empty(), "ad text is empty");
    assert!(
        text.len() <= MAX_AD_TEXT,
        "ad text is longer than {MAX_AD_TEXT} bytes"
    );
    if let Some(link) = link {
        assert!(
            link.len() <= MAX_AD_LINK,
            "ad link is longer than {MAX_AD_LINK} bytes"
        );
        // Only web links: nothing a browser would run, like `javascript:`.
        assert!(
            (link.starts_with("https://") || link.starts_with("http://"))
                && !link.chars().any(|c| c.is_whitespace() || c.is_control()),
            "ad link must be an http(s) URL"
        );
    }
}

/// Pays out an ad whose contest has closed, once: 80% into the post's
/// proceeds, 10% to its author, the rest as a platform fee.
fn settle_ad(token: u32, ad: &mut Ad) {
    if ad.settled || now() < ad.contest_ends() {
        return;
    }
    let post = get_post(ad.post_id);
    let (holder, author, platform) = ad_split(ad.bid);
    if holder > 0 {
        Tokens::call().toSub(token, post.proceeds_key(), holder.into());
    }
    pay(token, post.author, author, "Ad on your post");
    platform_fee(token, platform, "Ad");
    ad.settled = true;
    AdTable::read_write().put(ad).unwrap();
}

/// Mints the post's NFT for its final holder, once its auction has closed.
/// A no-op if it already has one.
fn settle_post(post: &mut Post) -> u32 {
    if let Some(nft) = post.nft_id {
        return nft;
    }
    assert!(!post.is_open(), "the auction is still open");
    let nft = Nft::call().mint(None);
    // A user accepts NFTs automatically unless they turned that off; then it
    // waits for them to accept it.
    Nft::call().transfer(nft, post.holder, format!("Post {}", post.id).as_str().into());
    post.nft_id = Some(nft);
    PostTable::read_write().put(post).unwrap();
    service::Wrapper::emit()
        .history()
        .settled(post.id, post.holder, nft);
    nft
}

/// Ad proceeds waiting in `post`'s sub-account.
fn proceeds(token: u32, post: &Post) -> u64 {
    Tokens::call()
        .getSubBal(token, post.proceeds_key())
        .map(|q| q.value)
        .unwrap_or(0)
}

#[psibase::service(name = "social", tables = "tables", recursive = true)]
pub mod service {
    use super::*;
    use psibase::{get_sender, Memo};

    /// Sets up the config and the event indexes. Safe to call again: a
    /// deploy does, which registers indexes added since.
    #[action]
    fn init() {
        if ConfigTable::read().get_index_pk().get(&()).is_none() {
            save_config(&Config::default());
        }
        // `outbid` by the account that was outbid, so a user can be told.
        psibase::services::events::Wrapper::call().addIndex(
            psibase::EventDb::HistoryEvent,
            SERVICE,
            psibase::MethodNumber::from("outbid"),
            0,
        );
    }

    /// Sets the token every fee and bid is paid in. Only the service account
    /// can call this, and only once.
    #[action]
    fn set_token(token_id: u32) {
        assert!(get_sender() == SERVICE, "only social can set the token");
        let mut cfg = config();
        assert!(cfg.token_id.is_none(), "the token is already set");
        Tokens::call().getToken(token_id);
        cfg.token_id = Some(token_id);
        save_config(&cfg);
    }

    /// Sets the account platform fees go to: thread and posting fees, and the
    /// rest of each bid. Account 0 (the empty name) burns them instead. Only
    /// the service account can call this.
    #[action]
    fn set_fee_to(account: AccountNumber) {
        assert!(
            get_sender() == SERVICE,
            "only social can set the fee account"
        );
        let fee_to = if account.value == 0 {
            None
        } else {
            assert!(
                Accounts::call().exists(account),
                "account {account} does not exist"
            );
            // Tokens cannot credit an account to itself.
            assert!(account != SERVICE, "social cannot pay its fees to itself");
            Some(account)
        };
        let mut cfg = config();
        cfg.fee_to = fee_to;
        save_config(&cfg);
    }

    /// Sets the thread creation fee in raw units. Only the service account can call this.
    #[action]
    fn set_thrd_fee(fee: u64) {
        assert!(
            get_sender() == SERVICE,
            "only social can set the thread fee"
        );
        let mut cfg = config();
        cfg.thread_fee = fee;
        save_config(&cfg);
    }

    /// Sets the lowest posting fee in `thread`, in raw units. The fee never
    /// decays below it, and rises to it at once if it is lower. Only the
    /// service account can call this.
    #[action]
    fn set_min_fee(thread: AccountNumber, fee: u64) {
        assert!(
            get_sender() == SERVICE,
            "only social can set a thread's minimum posting fee"
        );
        Diff::call().set_floor(get_thread(thread).fee_nft, fee);
    }

    /// Opens a Favor payment for the sender. In the same transaction, run
    /// Favor's `path_cash` to social, then a social action with `via_favor`.
    /// That action is paid by exactly what the `path_cash` delivered. The
    /// transaction fails if the payment is opened and not used.
    #[action]
    fn favor_start() {
        let payer = get_sender();
        let table = FavorPayTable::read_write();
        assert!(
            table.get_index_pk().iter().next().is_none(),
            "a Favor payment is already open in this transaction",
        );
        table
            .put(&FavorPay {
                payer,
                before: favor_credit(token()),
            })
            .unwrap();
        Transact::call().setWork(true);
    }

    /// Creates a thread. Anyone can, for the thread creation fee, a platform fee.
    ///
    /// `max_fee` caps the fee, in case it changes. Pay by crediting social at
    /// least the fee, or with `via_favor` (see `favor_start`).
    #[action]
    fn create_thread(
        name: AccountNumber,
        title: Memo,
        description: String,
        max_fee: u64,
        via_favor: bool,
    ) {
        let creator = get_sender();
        assert!(
            name.value != 0 && !name.is_subaccount(),
            "thread name is empty or has a subaccount",
        );
        assert!(!title.to_string().trim().is_empty(), "title is empty");
        assert!(
            description.len() <= MAX_DESCRIPTION,
            "description is longer than {MAX_DESCRIPTION} bytes",
        );
        assert!(
            ThreadTable::read().get_index_pk().get(&name).is_none(),
            "thread already exists",
        );

        let token = token();
        let fee = config().thread_fee;
        assert!(fee <= max_fee, "the thread fee is now {fee} raw units");
        take_payment(token, creator, fee, via_favor);
        platform_fee(token, fee, "Thread fee");

        let fee_nft = Diff::call().create(
            0,
            WEEK,
            POST_TARGET,
            POST_TARGET,
            0,
            FEE_INCREASE_PPM,
            FEE_DECREASE_PPM,
        );
        // DiffAdjust credits the admin NFT. Accept it so social administers the curve.
        Nft::call().debit(fee_nft, "Thread posting fee".into());

        ThreadTable::read_write()
            .put(&Thread {
                name,
                title,
                description,
                creator,
                fee_nft,
                post_count: 0,
                created_at: now(),
                reply_bid: None,
            })
            .unwrap();
        Wrapper::emit().history().thread_made(name, creator);
    }

    /// Posts in a thread and returns the post id. Pays the thread's posting
    /// fee, a platform fee that becomes the post's opening price. The author
    /// is its first holder.
    #[action]
    fn post(thread: AccountNumber, body: String, max_fee: u64, via_favor: bool) -> u64 {
        let fee_nft = get_thread(thread).fee_nft;
        let token = token();
        let fee = Diff::call().increment(fee_nft, 1);
        assert!(fee <= max_fee, "the posting fee is now {fee} raw units");
        take_payment(token, get_sender(), fee, via_favor);
        platform_fee(token, fee, "Posting fee");
        add_post(thread, 0, body, fee)
    }

    /// Replies to a post or another reply, for free. The reply opens at
    /// price 0 with its author as holder, and does not count toward the
    /// thread's posting fee. Its first bid is the thread's reply bid.
    #[action]
    fn reply(parent: u64, body: String) -> u64 {
        let thread = get_post(parent).thread;
        add_post(thread, parent, body, 0)
    }

    /// Sets the first bid on a reply in `thread`, in raw units. 0 starts
    /// replies at 1 raw unit. Only the service account can call this.
    #[action]
    fn set_reply_bid(thread: AccountNumber, price: u64) {
        assert!(
            get_sender() == SERVICE,
            "only social can set a thread's reply bid"
        );
        let mut row = get_thread(thread);
        row.reply_bid = Some(price);
        ThreadTable::read_write().put(&row).unwrap();
    }

    /// Bids on a post or reply. `price` must be the next bid: 130% of the
    /// current price, or the thread's reply bid for a reply nobody has bid on.
    /// The previous holder gets 110% of what they paid, the author 10%, and
    /// the rest is a platform fee. You cannot outbid yourself.
    ///
    /// Bidding closes 7 days after the post was made. A bid in the last 10
    /// minutes moves the close to 10 minutes after it, so nobody can snipe.
    #[action]
    fn bid(id: u64, price: u64, via_favor: bool) {
        let bidder = get_sender();
        let mut row = get_post(id);
        assert!(row.is_open(), "the auction on this post has closed");
        assert!(row.holder != bidder, "you already hold this bid");
        let reply_bid = get_thread(row.thread).reply_bid.unwrap_or(0);
        let split =
            next_bid(&row, reply_bid).expect("this post's price is too high to bid on");
        let next = split.paid;
        assert!(price == next, "the next bid is {next} raw units");

        let token = token();
        take_payment(token, bidder, next, via_favor);
        let previous = row.holder;
        pay(token, previous, split.refund, "Outbid");
        pay(token, row.author, split.author, "Author cut");
        platform_fee(token, split.platform, "Bid");

        let extended = TimePointSec {
            seconds: now().seconds + AUCTION_EXTENSION_SECONDS,
        };
        let closes = row.closes_at().max(extended);
        // A post from before auctions has no close-time row yet; this adds one.
        set_closing(id, row.thread, row.parent, Some(row.closes_at()), closes);
        row.ends_at = Some(closes);
        row.price = next;
        row.holder = bidder;
        row.bids += 1;
        PostTable::read_write().put(&row).unwrap();

        Wrapper::emit()
            .history()
            .outbid(previous, id, bidder, next, split.refund);
    }

    /// Bids for `post_id`'s ad slot. If the slot is free, this opens a one
    /// minute contest at the network ad price. During a contest, it outbids
    /// the leader at 110% of their bid; they get their bid back, and the
    /// contest runs another minute. Once a minute passes with no outbid, the
    /// leading ad runs for an hour. A live ad cannot be outbid; the slot opens
    /// again when its hour is up.
    ///
    /// `max_price` caps what you pay, in case the price moves. Pay as for a
    /// bid. The winning bid splits 80% to the post's NFT holder (collected
    /// with `collect`), 10% to its author, 10% to the platform. `link` must be
    /// an http(s) URL.
    #[action]
    fn advertise(
        post_id: u64,
        text: String,
        link: Option<String>,
        max_price: u64,
        via_favor: bool,
    ) {
        let advertiser = get_sender();
        check_ad(&text, &link);
        get_post(post_id);
        let token = token();
        let table = AdTable::read_write();
        let current = table.get_index_pk().get(&post_id);
        let time = now();

        let price = match &current {
            Some(ad) if time < ad.contest_ends() => {
                assert!(
                    ad.advertiser != advertiser,
                    "you already lead this ad contest"
                );
                let next = next_ad_bid(ad.bid).expect("this ad bid is too high to outbid");
                assert!(next <= max_price, "the next ad bid is {next} raw units");
                next
            }
            Some(ad) if time < ad.live_until() => {
                panic!(
                    "this post's ad slot is taken until {}",
                    ad.live_until().seconds
                );
            }
            _ => {
                let open = Diff::call().increment(ad_limiter(), 1);
                assert!(open <= max_price, "the ad price is now {open} raw units");
                open
            }
        };

        take_payment(token, advertiser, price, via_favor);
        match current {
            Some(ad) if time < ad.contest_ends() => {
                pay(token, ad.advertiser, ad.bid, "Ad outbid");
                Wrapper::emit()
                    .history()
                    .ad_outbid(ad.advertiser, post_id, advertiser, price);
            }
            Some(mut ad) => settle_ad(token, &mut ad),
            None => {}
        }
        table
            .put(&Ad {
                post_id,
                advertiser,
                text,
                link,
                bid: price,
                bid_at: time,
                settled: false,
            })
            .unwrap();
        Wrapper::emit().history().ad_bid(post_id, advertiser, price);
    }

    /// Takes down `post_id`'s ad, for breaching the terms of service. The
    /// advertiser is not refunded: the bid is split as if the ad had run. The
    /// slot is free again at once. Only the service account can call this.
    #[action]
    fn remove_ad(post_id: u64) {
        assert!(get_sender() == SERVICE, "only social can remove an ad");
        let table = AdTable::read_write();
        let mut ad = table
            .get_index_pk()
            .get(&post_id)
            .expect("this post has no ad");
        if !ad.settled {
            // Close the contest now so the bid splits.
            ad.bid_at = TimePointSec {
                seconds: now().seconds - AD_CONTEST_SECONDS,
            };
            settle_ad(token(), &mut ad);
        }
        table.remove(&ad);
        Wrapper::emit().history().ad_removed(post_id, ad.advertiser);
    }

    /// Mints the post's NFT for its final holder once its auction has closed.
    /// Anyone can call this; `collect` also does it.
    #[action]
    fn settle(post_id: u64) -> u32 {
        settle_post(&mut get_post(post_id))
    }

    /// Pays the post's NFT holder its ad proceeds. Settles the post and any
    /// closed ad contest first. Only the account holding the NFT can collect.
    #[action]
    fn collect(post_id: u64) -> u64 {
        let token = token();
        let mut post = get_post(post_id);
        let nft = settle_post(&mut post);
        let owner = Nft::call().getNft(nft).map(|n| n.owner);
        let sender = get_sender();
        assert!(
            owner == Some(sender),
            "only the holder of this post's NFT can collect; accept the NFT first if it is waiting for you"
        );
        if let Some(mut ad) = AdTable::read().get_index_pk().get(&post_id) {
            settle_ad(token, &mut ad);
        }
        let amount = proceeds(token, &post);
        if amount > 0 {
            Tokens::call().fromSub(token, post.proceeds_key(), amount.into());
            pay(token, sender, amount, "Ad proceeds");
        }
        Wrapper::emit().history().collected(post_id, sender, amount);
        amount
    }

    /// Raw units of ad proceeds `post_id`'s NFT holder can collect: what is in
    /// its sub-account, plus 80% of a closed contest not yet split. Read-only.
    #[action]
    fn earned(post_id: u64) -> u64 {
        let Some(token) = config().token_id else {
            return 0;
        };
        let post = get_post(post_id);
        let pending = AdTable::read()
            .get_index_pk()
            .get(&post_id)
            .filter(|ad| !ad.settled && now() >= ad.contest_ends())
            .map(|ad| ad_split(ad.bid).0)
            .unwrap_or(0);
        proceeds(token, &post) + pending
    }

    /// Sets the lowest price that opens an ad contest, in raw units. Only the
    /// service account can call this.
    #[action]
    fn set_ad_price(minimum: u64) {
        assert!(get_sender() == SERVICE, "only social can set the ad price");
        Diff::call().set_floor(ad_limiter(), minimum);
    }

    /// Sets how many ad contests an hour, network-wide, the ad price aims
    /// for. More raises it, fewer lets it fall. Only the service account can
    /// call this.
    #[action]
    fn set_ad_target(per_hour: u32) {
        assert!(get_sender() == SERVICE, "only social can set the ad target");
        Diff::call().set_targets(ad_limiter(), per_hour, per_hour);
    }

    #[event(history)]
    pub fn thread_made(name: AccountNumber, creator: AccountNumber) {}

    /// `post_id`'s auction closed and `holder` got NFT `nft_id`.
    #[event(history)]
    pub fn settled(post_id: u64, holder: AccountNumber, nft_id: u32) {}

    #[event(history)]
    pub fn ad_bid(post_id: u64, advertiser: AccountNumber, bid: u64) {}

    /// `account` was outbid for `post_id`'s ad slot and got their bid back.
    #[event(history)]
    pub fn ad_outbid(account: AccountNumber, post_id: u64, bidder: AccountNumber, bid: u64) {}

    #[event(history)]
    pub fn ad_removed(post_id: u64, advertiser: AccountNumber) {}

    #[event(history)]
    pub fn collected(post_id: u64, holder: AccountNumber, amount: u64) {}

    #[event(history)]
    pub fn posted(id: u64, thread: AccountNumber, parent: u64, author: AccountNumber, fee: u64) {}

    /// `account` was outbid on post `id` and got `refund` back.
    #[event(history)]
    pub fn outbid(account: AccountNumber, id: u64, bidder: AccountNumber, price: u64, refund: u64) {
    }
}
