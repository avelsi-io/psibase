#[psibase::service(name = "social+1")]
#[allow(non_snake_case)]
mod service {
    use async_graphql::connection::{Connection, CursorType, Edge};
    use async_graphql::{Enum, Object, OutputType, SimpleObject};
    use psibase::services::diff_adjust::Wrapper as Diff;
    use psibase::services::tokens::Wrapper as Tokens;
    use psibase::services::transact::Wrapper as Transact;
    use psibase::*;
    use serde::Deserialize;
    use social::tables::{
        ClosingTable, Config, ConfigTable, Post, PostTable, Thread, ThreadTable,
    };

    /// A row of `history.social.outbid`: `account` was outbid on post `id` by
    /// `bidder`, who paid `price`, and got `refund` back.
    #[derive(Deserialize, SimpleObject)]
    struct OutbidEvent {
        account: AccountNumber,
        #[serde(deserialize_with = "u64_from_any")]
        id: u64,
        bidder: AccountNumber,
        #[serde(deserialize_with = "u64_from_any")]
        price: u64,
        #[serde(deserialize_with = "u64_from_any")]
        refund: u64,
    }

    /// Event rows carry u64s as numbers or strings.
    fn u64_from_any<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
        match serde_json::Value::deserialize(d)? {
            serde_json::Value::Number(n) => {
                n.as_u64().ok_or_else(|| serde::de::Error::custom("not a u64"))
            }
            serde_json::Value::String(s) => s.parse().map_err(serde::de::Error::custom),
            _ => Err(serde::de::Error::custom("not a u64")),
        }
    }

    #[derive(Enum, Copy, Clone, Eq, PartialEq)]
    enum Sort {
        /// Highest price first. At equal prices, the newest first.
        Trending,
        /// Newest first.
        Latest,
    }

    #[derive(Enum, Copy, Clone, Eq, PartialEq)]
    enum FeedSort {
        /// Posts still taking bids, highest price first. At equal prices, the
        /// newest first.
        Trending,
        /// Newest first, open or closed.
        Latest,
        /// Posts whose auction has closed, highest price first.
        Finished,
    }

    #[derive(SimpleObject)]
    struct AdSettingsView {
        /// Raw units that open an ad contest right now.
        price: u64,
        /// Raw units the price never falls below. Set by the social account.
        minimum: u64,
        /// Contests an hour, network-wide, the price aims for.
        target_per_hour: u32,
    }

    #[derive(SimpleObject)]
    struct ConfigView {
        token_id: Option<u32>,
        /// Decimal places of the token, once it is set.
        precision: Option<u8>,
        /// Raw units charged to create a thread.
        thread_fee: u64,
        /// Where platform fees go. Null burns them.
        fee_to: Option<AccountNumber>,
    }

    /// A thread's posting fee and the rate limiter behind it.
    #[derive(SimpleObject)]
    struct ThreadFeeView {
        /// Raw units the next post pays.
        current: u64,
        /// Raw units the fee never decays below. Set by the social account.
        minimum: u64,
        /// Posts per window the thread can take before the fee rises.
        target: u32,
        window_seconds: u32,
        /// Parts per million the fee rises by when the thread is over target.
        increase_ppm: u32,
        /// Parts per million the fee falls by after a window under target.
        decrease_ppm: u32,
        /// Raw units the first bid on a reply pays, as set. 0 means 1 raw
        /// unit. Replies themselves are free.
        reply_bid: u64,
    }

    fn config() -> Config {
        ConfigTable::with_service(social::SERVICE)
            .get_index_pk()
            .get(&())
            .unwrap_or_default()
    }

    fn now() -> TimePointSec {
        Transact::call().currentBlock().time.seconds()
    }

    const MAX_TIME: TimePointSec = TimePointSec { seconds: i64::MAX };

    /// A cursor for a list ranked by (price, id), highest first.
    fn rank_cursor(post: &Post) -> String {
        format!("{}:{}", post.price, post.id)
    }

    fn parse_rank_cursor(cursor: &str) -> async_graphql::Result<(u64, u64)> {
        let bad = || async_graphql::Error::new("bad cursor");
        let (price, id) = cursor.split_once(':').ok_or_else(bad)?;
        Ok((price.parse().map_err(|_| bad())?, id.parse().map_err(|_| bad())?))
    }

    /// One page of `posts`, which must come highest (price, id) first.
    fn rank_page(
        posts: impl Iterator<Item = Post>,
        first: Option<i32>,
        after: Option<String>,
    ) -> async_graphql::Result<Connection<String, Post>> {
        let first = first.unwrap_or(20).clamp(0, 100) as usize;
        let after = after.as_deref().map(parse_rank_cursor).transpose()?;
        let mut rest = posts
            .skip_while(|p| after.is_some_and(|key| (p.price, p.id) >= key))
            .take(first + 1)
            .collect::<Vec<_>>();
        let has_next = rest.len() > first;
        rest.truncate(first);
        let mut page = Connection::new(after.is_some(), has_next);
        page.edges = rest
            .into_iter()
            .map(|post| Edge::new(rank_cursor(&post), post))
            .collect();
        Ok(page)
    }

    /// `descending`, with the index cursors as plain strings so every feed
    /// returns the same type.
    async fn descending_str<K: ToKey, R: TableRecord + OutputType>(
        query: TableQuery<K, R>,
        first: Option<i32>,
        after: Option<String>,
    ) -> async_graphql::Result<Connection<String, R>> {
        let page = descending(query, first, after).await?;
        let mut out = Connection::new(page.has_previous_page, page.has_next_page);
        out.edges = page
            .edges
            .into_iter()
            .map(|edge| Edge::new(edge.cursor.encode_cursor(), edge.node))
            .collect();
        Ok(out)
    }

    /// Live posts, highest (price, id) first. The close-time table finds the
    /// open ones by id; ranking them happens here.
    fn live_ranked(ids: impl Iterator<Item = u64>) -> impl Iterator<Item = Post> {
        let posts = PostTable::with_service(social::SERVICE);
        let index = posts.get_index_pk();
        let mut live: Vec<Post> = ids.filter_map(|id| index.get(&id)).collect();
        live.sort_by(|a, b| (b.price, b.id).cmp(&(a.price, a.id)));
        live.into_iter()
    }

    /// Pages an index from its end. The rank and id indexes sort ascending, so
    /// the end holds the highest price or the newest id. `first` and `after`
    /// work as usual on the reversed order.
    async fn descending<K: ToKey, R: TableRecord + OutputType>(
        query: TableQuery<K, R>,
        first: Option<i32>,
        after: Option<String>,
    ) -> async_graphql::Result<Connection<RawKey, R>> {
        let paging_back = after.is_some();
        let page = query
            .last(Some(first.unwrap_or(20).clamp(0, 100)))
            .before(after)
            .query()
            .await?;
        let mut reversed = Connection::new(paging_back, page.has_previous_page);
        reversed.edges = page.edges.into_iter().rev().collect();
        Ok(reversed)
    }

    struct Query;

    #[Object]
    impl Query {
        async fn config(&self) -> ConfigView {
            let cfg = config();
            ConfigView {
                token_id: cfg.token_id,
                precision: cfg
                    .token_id
                    .map(|id| Tokens::call().getToken(id).precision.value()),
                thread_fee: cfg.thread_fee,
                fee_to: cfg.fee_to,
            }
        }

        async fn thread(&self, name: AccountNumber) -> Option<Thread> {
            ThreadTable::with_service(social::SERVICE)
                .get_index_pk()
                .get(&name)
        }

        /// Every thread, by name.
        async fn threads(
            &self,
            first: Option<i32>,
            after: Option<String>,
        ) -> async_graphql::Result<Connection<RawKey, Thread>> {
            TableQuery::new(ThreadTable::with_service(social::SERVICE).get_index_pk())
                .first(Some(first.unwrap_or(50).clamp(0, 200)))
                .after(after)
                .query()
                .await
        }

        /// Raw units the next post in `thread` pays. 0 for a missing thread.
        async fn posting_fee(&self, thread: AccountNumber) -> u64 {
            ThreadTable::with_service(social::SERVICE)
                .get_index_pk()
                .get(&thread)
                .map(|row| Diff::call().get_diff(row.fee_nft))
                .unwrap_or(0)
        }

        /// `thread`'s root posting fee, its minimum and weekly target, and its
        /// reply bid. Null for a missing thread.
        async fn thread_fee(&self, thread: AccountNumber) -> Option<ThreadFeeView> {
            let row = ThreadTable::with_service(social::SERVICE)
                .get_index_pk()
                .get(&thread)?;
            let limit = Diff::call().get(row.fee_nft)?;
            Some(ThreadFeeView {
                current: Diff::call().get_diff(row.fee_nft),
                minimum: limit.floor_difficulty,
                target: limit.target_max,
                window_seconds: limit.window_seconds,
                increase_ppm: limit.increase_ppm,
                decrease_ppm: limit.decrease_ppm,
                reply_bid: row.reply_bid.unwrap_or(0),
            })
        }

        async fn post(&self, id: u64) -> Option<Post> {
            PostTable::with_service(social::SERVICE)
                .get_index_pk()
                .get(&id)
        }

        /// The ad price and the settings behind it.
        async fn ad_settings(&self) -> AdSettingsView {
            match config().ad_nft.and_then(|nft| Diff::call().get(nft).map(|l| (nft, l))) {
                Some((nft, limit)) => AdSettingsView {
                    price: Diff::call().get_diff(nft),
                    minimum: limit.floor_difficulty,
                    target_per_hour: limit.target_max,
                },
                // Not created until the first ad or setting: it starts at 0.
                None => AdSettingsView {
                    price: 0,
                    minimum: 0,
                    target_per_hour: social::AD_TARGET_PER_HOUR,
                },
            }
        }

        /// Root posts, across every thread or in one `thread`.
        async fn posts(
            &self,
            thread: Option<AccountNumber>,
            sort: FeedSort,
            first: Option<i32>,
            after: Option<String>,
        ) -> async_graphql::Result<Connection<String, Post>> {
            let table = PostTable::with_service(social::SERVICE);
            let open_from = TimePointSec {
                seconds: now().seconds + 1,
            };
            let closing = ClosingTable::with_service(social::SERVICE);
            match (thread, sort) {
                (None, FeedSort::Trending) => {
                    let index = closing.get_index_pk();
                    let ids = index
                        .range((0u64, open_from, 0u64)..=(0u64, MAX_TIME, u64::MAX))
                        .map(|c| c.post_id);
                    rank_page(live_ranked(ids), first, after)
                }
                (Some(thread), FeedSort::Trending) => {
                    let index = closing.get_index_by_thread();
                    let ids = index
                        .range((thread, 0u64, open_from, 0u64)..=(thread, 0u64, MAX_TIME, u64::MAX))
                        .map(|c| c.post_id);
                    rank_page(live_ranked(ids), first, after)
                }
                // Walks the rank index from the top, skipping posts still open.
                // At most every live post is skipped.
                (None, FeedSort::Finished) => {
                    let index = table.get_index_by_parent_rank();
                    let closed = index
                        .range((0u64, 0u64, 0u64)..=(0u64, u64::MAX, u64::MAX))
                        .rev()
                        .filter(|p| !p.is_open());
                    rank_page(closed, first, after)
                }
                (Some(thread), FeedSort::Finished) => {
                    let index = table.get_index_by_thread_rank();
                    let closed = index
                        .range((thread, 0u64, 0u64, 0u64)..=(thread, 0u64, u64::MAX, u64::MAX))
                        .rev()
                        .filter(|p| !p.is_open());
                    rank_page(closed, first, after)
                }
                (None, FeedSort::Latest) => {
                    let index = table.get_index_by_parent_new();
                    descending_str(TableQuery::subindex::<u64>(index, &0u64), first, after).await
                }
                (Some(thread), FeedSort::Latest) => {
                    let index = table.get_index_by_thread_new();
                    let query = TableQuery::subindex::<u64>(index, &(thread, 0u64));
                    descending_str(query, first, after).await
                }
            }
        }

        /// Direct replies to `parent`. Trending ranks every reply by price,
        /// open or closed, so the best replies stay on top.
        async fn replies(
            &self,
            parent: u64,
            sort: Sort,
            first: Option<i32>,
            after: Option<String>,
        ) -> async_graphql::Result<Connection<String, Post>> {
            let table = PostTable::with_service(social::SERVICE);
            match sort {
                Sort::Trending => {
                    let index = table.get_index_by_parent_rank();
                    descending_str(
                        TableQuery::subindex::<(u64, u64)>(index, &parent),
                        first,
                        after,
                    )
                    .await
                }
                Sort::Latest => {
                    let index = table.get_index_by_parent_new();
                    descending_str(TableQuery::subindex::<u64>(index, &parent), first, after)
                        .await
                }
            }
        }

        /// The times `user` was outbid, newest last. `last` defaults to 20.
        async fn outbids(
            &self,
            user: AccountNumber,
            last: Option<i32>,
            before: Option<String>,
        ) -> async_graphql::Result<EventConnection<OutbidEvent>> {
            EventQuery::new("history.social.outbid")
                .condition_with_params("account = ?", vec![user.to_string()])
                .last(last.or(Some(20)))
                .before(before)
                .query()
        }

        /// Raw units of the social token in `user`'s wallet.
        async fn balance(&self, user: AccountNumber) -> u64 {
            match config().token_id {
                Some(token) => Tokens::call().getBalance(token, user).value,
                None => 0,
            }
        }

        /// Raw units social has credited `user` (refunds, author cuts, change)
        /// that they have not accepted yet.
        async fn owed(&self, user: AccountNumber) -> u64 {
            match config().token_id {
                Some(token) => {
                    Tokens::call()
                        .getSharedBal(token, social::SERVICE, user)
                        .value
                }
                None => 0,
            }
        }
    }

    #[action]
    fn serveSys(
        request: HttpRequest,
        _socket: Option<i32>,
        _user: Option<AccountNumber>,
    ) -> Option<HttpReply> {
        None.or_else(|| serve_graphql(&request, Query))
            .or_else(|| serve_graphiql(&request))
    }
}
