#![allow(non_snake_case)]

use crate::{bid_split, BidSplit};

fn next(price: u64) -> u64 {
    bid_split(price).unwrap().paid
}

#[test]
fn ladder_prices() {
    assert_eq!(next(0), 1);
    assert_eq!(next(1), 2);
    assert_eq!(next(1_000_000), 1_300_000);
}

#[test]
fn bid_split_is_110_10_and_the_rest_is_a_platform_fee() {
    assert_eq!(
        bid_split(1_000_000),
        Some(BidSplit {
            paid: 1_300_000,
            refund: 1_100_000,
            author: 100_000,
            platform: 100_000,
        })
    );
    // Nothing to refund on an opening price of 0. The 1 raw unit is a platform fee.
    assert_eq!(
        bid_split(0),
        Some(BidSplit {
            paid: 1,
            refund: 0,
            author: 0,
            platform: 1,
        })
    );
}

/// The last price whose 130% bid fits in a u64.
const LAST_BIDDABLE: u64 = 14_189_803_133_622_732_012;

#[test]
fn bidding_stops_where_the_next_bid_would_not_fit() {
    let last = bid_split(LAST_BIDDABLE).unwrap();
    assert_eq!(last.paid, u64::MAX);
    assert_eq!(last.refund + last.author + last.platform, last.paid);
    assert_eq!(bid_split(LAST_BIDDABLE + 1), None);
    assert_eq!(bid_split(u64::MAX), None);
}

#[test]
fn every_bid_up_the_ladder_adds_up() {
    let mut price = 0;
    let mut bids = 0;
    while let Some(split) = bid_split(price) {
        assert_eq!(
            split.refund + split.author + split.platform,
            split.paid,
            "price {price}"
        );
        assert!(split.paid > price);
        price = split.paid;
        bids += 1;
    }
    // The walk ends at a price whose next bid would overflow, without panicking.
    assert!(price > LAST_BIDDABLE);
    assert!(bids > 150, "{bids} bids");
}

mod chain {
    use crate::Wrapper as Social;
    use crate::FAVOR;
    use psibase::fracpack::Pack;
    use psibase::services::nft::Wrapper as Nfts;
    use psibase::services::tokens::{BalanceFlags, Precision, Quantity, Wrapper as Tokens, TID};
    use psibase::*;

    const ALICE: AccountNumber = account!("alice");
    const BOB: AccountNumber = account!("bob");
    const CAROL: AccountNumber = account!("carol");
    const THREAD: AccountNumber = account!("cats");

    /// Pass `push(...).trace.error`.
    fn assert_error(error: Option<String>, message: &str) {
        let err = error.expect("expected the action to fail");
        assert!(
            err.contains(message),
            "\"{err}\" does not contain \"{message}\""
        );
    }

    fn balance(chain: &Chain, token: TID, account: AccountNumber) -> u64 {
        Tokens::push(chain)
            .getBalance(token, account)
            .get()
            .unwrap()
            .value
    }

    fn credit_social(chain: &Chain, token: TID, from: AccountNumber, amount: u64) {
        Tokens::push_from(chain, from)
            .credit(token, Social::SERVICE, amount.into(), "".into())
            .get()
            .unwrap();
    }

    fn next(price: u64) -> u64 {
        super::next(price)
    }

    /// Pushes `actions` as one transaction.
    fn push_tx(chain: &Chain, actions: Vec<Action>) -> TransactionTrace {
        let mut trx = Transaction {
            tapos: Default::default(),
            actions,
            claims: vec![],
        };
        chain.fill_tapos(&mut trx, 2);
        chain.push(&SignedTransaction {
            transaction: trx.packed().into(),
            proofs: vec![],
            subjectiveData: None,
        })
    }

    fn favor_credit(chain: &Chain, token: TID) -> u64 {
        Tokens::push(chain)
            .getSharedBal(token, FAVOR, Social::SERVICE)
            .get()
            .unwrap()
            .value
    }

    /// Gives Favor `amount` tokens, as if people had sold it some.
    fn fund_favor(chain: &Chain, token: TID, amount: u64) {
        Tokens::push_from(chain, ALICE)
            .credit(token, FAVOR, amount.into(), "".into())
            .get()
            .unwrap();
        let pending = Tokens::push(chain)
            .getSharedBal(token, ALICE, FAVOR)
            .get()
            .unwrap();
        if pending.value > 0 {
            Tokens::push_from(chain, FAVOR)
                .debit(token, ALICE, pending, "".into())
                .get()
                .unwrap();
        }
    }

    /// What Favor's `path_cash` to social does: Favor credits social the tokens.
    fn favor_delivers(token: TID, amount: u64) -> Action {
        Tokens::pack_from(FAVOR).credit(token, Social::SERVICE, amount.into(), "".into())
    }

    fn setup(chain: &Chain) -> TID {
        for account in [ALICE, BOB, CAROL] {
            chain.new_account(account).unwrap();
        }
        chain.finish_block();

        let supply = 1_000_000_0000u64;
        let token = Tokens::push_from(chain, ALICE)
            .create(Precision::new(4).unwrap(), Quantity::from(supply))
            .get()
            .unwrap();
        let nft = Tokens::push(chain).getToken(token).get().unwrap().nft_id;
        Nfts::push_from(chain, ALICE)
            .debit(nft, "".into())
            .get()
            .unwrap();
        Tokens::push_from(chain, ALICE)
            .mint(token, Quantity::from(supply), "".into())
            .get()
            .unwrap();
        for account in [ALICE, BOB, CAROL] {
            Tokens::push_from(chain, account)
                .setUserConf(BalanceFlags::AUTO_DEBIT.index(), true)
                .get()
                .unwrap();
        }
        for account in [BOB, CAROL] {
            Tokens::push_from(chain, ALICE)
                .credit(token, account, 100_000_0000u64.into(), "".into())
                .get()
                .unwrap();
        }

        Social::push_from(chain, Social::SERVICE)
            .set_token(token)
            .get()
            .unwrap();
        Social::push_from(chain, ALICE)
            .create_thread(THREAD, "Cats".into(), "All about cats".into(), 0, false)
            .get()
            .unwrap();
        token
    }

    fn ids(chain: &Chain, query: &str, field: &str) -> Vec<u64> {
        let reply: serde_json::Value = chain.graphql(Social::SERVICE, query).unwrap();
        reply["data"][field]["nodes"]
            .as_array()
            .unwrap_or_else(|| panic!("no nodes in {reply}"))
            .iter()
            .map(|node| match &node["id"] {
                serde_json::Value::String(id) => id.parse().unwrap(),
                id => id.as_u64().unwrap(),
            })
            .collect()
    }

    #[psibase::test_case(packages("Social"))]
    fn token_and_fee_are_set_by_the_service_only(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        assert_error(
            Social::push_from(&chain, ALICE)
                .set_token(token)
                .trace
                .error,
            "only social",
        );
        assert_error(
            Social::push_from(&chain, Social::SERVICE)
                .set_token(token)
                .trace
                .error,
            "already set",
        );
        assert_error(
            Social::push_from(&chain, ALICE).set_thrd_fee(5).trace.error,
            "only social",
        );

        Social::push_from(&chain, Social::SERVICE)
            .set_thrd_fee(5_0000)
            .get()?;
        assert_error(
            Social::push_from(&chain, BOB)
                .create_thread(account!("dogs"), "Dogs".into(), "".into(), 1_0000, false)
                .trace
                .error,
            "the thread fee is now",
        );
        let before = balance(&chain, token, BOB);
        credit_social(&chain, token, BOB, 7_0000);
        Social::push_from(&chain, BOB)
            .create_thread(account!("dogs"), "Dogs".into(), "".into(), 5_0000, false)
            .get()?;
        // The 5 is a platform fee and the rest of the 7 credited comes back.
        assert_eq!(balance(&chain, token, BOB), before - 5_0000);
        Ok(())
    }

    #[psibase::test_case(packages("Social"))]
    fn what_social_owes_you_pays_before_your_wallet(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        // Bob does not accept credits automatically, so his refund waits with social.
        Tokens::push_from(&chain, BOB)
            .setUserConf(BalanceFlags::AUTO_DEBIT.index(), false)
            .get()?;
        let owed = |chain: &Chain| {
            Tokens::push(chain)
                .getSharedBal(token, Social::SERVICE, BOB)
                .get()
                .unwrap()
                .value
        };
        Social::push_from(&chain, Social::SERVICE)
            .set_min_fee(THREAD, 1_0000)
            .get()?;
        credit_social(&chain, token, ALICE, 1_0000);
        let id = Social::push_from(&chain, ALICE)
            .post(THREAD, "first".into(), 1_0000, false)
            .get()?;
        credit_social(&chain, token, BOB, 1_3000);
        Social::push_from(&chain, BOB).bid(id, 1_3000, false).get()?;
        credit_social(&chain, token, CAROL, 1_6900);
        Social::push_from(&chain, CAROL).bid(id, 1_6900, false).get()?;
        assert_eq!(owed(&chain), 1_4300);

        // A post paid entirely from what social owes Bob leaves his wallet alone.
        let wallet = balance(&chain, token, BOB);
        Social::push_from(&chain, BOB)
            .post(THREAD, "on credit".into(), 1_0000, false)
            .get()?;
        assert_eq!(owed(&chain), 4300);
        assert_eq!(balance(&chain, token, BOB), wallet);

        // Not enough owed and nothing credited fails.
        assert_error(
            Social::push_from(&chain, BOB)
                .post(THREAD, "short".into(), 1_0000, false)
                .trace
                .error,
            "4300 social owes you",
        );

        // The wallet tops up the rest.
        credit_social(&chain, token, BOB, 5700);
        Social::push_from(&chain, BOB)
            .post(THREAD, "topped up".into(), 1_0000, false)
            .get()?;
        assert_eq!(owed(&chain), 0);
        assert_eq!(balance(&chain, token, BOB), wallet - 5700);
        Ok(())
    }

    #[psibase::test_case(packages("Social"))]
    fn the_service_sets_a_threads_minimum_posting_fee(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        let fee_query = format!("query {{ threadFee(thread: \"{THREAD}\") {{ current minimum }} }}");
        let fee = |chain: &Chain| -> (u64, u64) {
            let reply: serde_json::Value = chain.graphql(Social::SERVICE, &fee_query).unwrap();
            let field = |name: &str| match &reply["data"]["threadFee"][name] {
                serde_json::Value::String(v) => v.parse().unwrap(),
                v => v.as_u64().unwrap_or_else(|| panic!("no {name} in {reply}")),
            };
            (field("current"), field("minimum"))
        };
        assert_eq!(fee(&chain), (0, 0));

        assert_error(
            Social::push_from(&chain, ALICE)
                .set_min_fee(THREAD, 2_0000)
                .trace
                .error,
            "only social",
        );
        assert_error(
            Social::push_from(&chain, Social::SERVICE)
                .set_min_fee(account!("nope"), 2_0000)
                .trace
                .error,
            "thread does not exist",
        );

        Social::push_from(&chain, Social::SERVICE)
            .set_min_fee(THREAD, 2_0000)
            .get()?;
        chain.finish_block();
        assert_eq!(fee(&chain), (2_0000, 2_0000));

        // A post pays the minimum, and it is the post's opening price.
        assert_error(
            Social::push_from(&chain, BOB)
                .post(THREAD, "cheap".into(), 1_0000, false)
                .trace
                .error,
            "the posting fee is now 20000",
        );
        credit_social(&chain, token, BOB, 2_0000);
        let id = Social::push_from(&chain, BOB)
            .post(THREAD, "paid".into(), 2_0000, false)
            .get()?;
        let reply: serde_json::Value = chain
            .graphql(Social::SERVICE, &format!("query {{ post(id: {id}) {{ price }} }}"))
            .unwrap();
        assert_eq!(reply["data"]["post"]["price"].to_string().trim_matches('"'), "20000");

        // Lowering it lets the fee decay to the new minimum, not below it.
        Social::push_from(&chain, Social::SERVICE)
            .set_min_fee(THREAD, 0)
            .get()?;
        chain.finish_block();
        assert_eq!(fee(&chain).1, 0);
        Ok(())
    }

    #[psibase::test_case(packages("Social"))]
    fn bids_pay_the_previous_holder_and_the_author(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        let id = Social::push_from(&chain, ALICE)
            .post(THREAD, "first".into(), 0, false)
            .get()?;

        // Alice holds her own post at the opening price, so she cannot bid on it.
        assert_error(
            Social::push_from(&chain, ALICE)
                .bid(id, 1, false)
                .trace
                .error,
            "already hold",
        );
        assert_error(
            Social::push_from(&chain, BOB).bid(id, 5, false).trace.error,
            "the next bid is 1",
        );

        // Climb the ladder between Bob and Carol until the 130% step is real.
        let mut price = 0;
        let mut bidder = BOB;
        while price < 1_0000 {
            let bid = next(price);
            credit_social(&chain, token, bidder, bid);
            Social::push_from(&chain, bidder)
                .bid(id, bid, false)
                .get()?;
            price = bid;
            bidder = if bidder == BOB { CAROL } else { BOB };
        }
        let holder = if bidder == BOB { CAROL } else { BOB };

        let split = crate::bid_split(price).unwrap();
        let holder_before = balance(&chain, token, holder);
        let alice_before = balance(&chain, token, ALICE);
        credit_social(&chain, token, bidder, split.paid);
        Social::push_from(&chain, bidder)
            .bid(id, split.paid, false)
            .get()?;
        assert_eq!(balance(&chain, token, holder), holder_before + split.refund);
        assert_eq!(balance(&chain, token, ALICE), alice_before + split.author);
        assert_error(
            Social::push_from(&chain, bidder)
                .bid(id, next(split.paid), false)
                .trace
                .error,
            "already hold",
        );
        Ok(())
    }

    #[psibase::test_case(packages("Social"))]
    fn trending_ranks_by_price_then_newest(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        let post = |body: &str| {
            Social::push_from(&chain, ALICE)
                .post(THREAD, body.into(), 0, false)
                .get()
                .unwrap()
        };
        let first = post("one");
        let second = post("two");
        let third = post("three");

        let trending = "query { posts(sort: TRENDING, first: 10) { nodes { id } } }";
        let latest = "query { posts(sort: LATEST, first: 10) { nodes { id } } }";
        // All at price 0: the newest wins the tie.
        assert_eq!(ids(&chain, trending, "posts"), vec![third, second, first]);

        credit_social(&chain, token, BOB, 1);
        Social::push_from(&chain, BOB).bid(first, 1, false).get()?;
        assert_eq!(ids(&chain, trending, "posts"), vec![first, third, second]);
        assert_eq!(ids(&chain, latest, "posts"), vec![third, second, first]);

        let in_thread = format!(
            "query {{ posts(thread: \"{THREAD}\", sort: TRENDING, first: 10) {{ nodes {{ id }} }} }}"
        );
        assert_eq!(ids(&chain, &in_thread, "posts"), vec![first, third, second]);

        // Replies rank among their siblings and stay off the root lists.
        let reply = Social::push_from(&chain, CAROL)
            .reply(second, "agreed".into())
            .get()?;
        let replies = format!(
            "query {{ replies(parent: {second}, sort: TRENDING, first: 10) {{ nodes {{ id }} }} }}"
        );
        assert_eq!(ids(&chain, &replies, "replies"), vec![reply]);
        assert_eq!(ids(&chain, latest, "posts"), vec![third, second, first]);
        Ok(())
    }

    fn wait(chain: &Chain, seconds: i64) {
        chain.start_block_after(Seconds::new(seconds).into());
    }

    fn post_json(chain: &Chain, id: u64, fields: &str) -> serde_json::Value {
        let reply: serde_json::Value = chain
            .graphql(Social::SERVICE, &format!("query {{ post(id: {id}) {{ {fields} }} }}"))
            .unwrap();
        reply["data"]["post"].clone()
    }

    fn raw(value: &serde_json::Value) -> u64 {
        match value {
            serde_json::Value::String(s) => s.parse().unwrap(),
            v => v.as_u64().unwrap_or_else(|| panic!("not a number: {v}")),
        }
    }

    #[psibase::test_case(packages("Social"))]
    fn auctions_close_after_a_week_with_soft_extensions(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        let id = Social::push_from(&chain, ALICE)
            .post(THREAD, "first".into(), 0, false)
            .get()?;
        let trending = "query { posts(sort: TRENDING, first: 10) { nodes { id } } }";
        let finished = "query { posts(sort: FINISHED, first: 10) { nodes { id } } }";
        // (post id, who outbid them, their refund) for each time `user` was outbid.
        let outbids = |chain: &Chain, user: AccountNumber| -> Vec<(u64, String, u64)> {
            let reply: serde_json::Value = chain
                .graphql(
                    Social::SERVICE,
                    &format!(
                        "query {{ outbids(user: \"{user}\") {{ edges {{ node {{ id bidder refund }} }} }} }}"
                    ),
                )
                .unwrap();
            reply["data"]["outbids"]["edges"]
                .as_array()
                .unwrap_or_else(|| panic!("no outbids in {reply}"))
                .iter()
                .map(|e| {
                    let n = &e["node"];
                    (raw(&n["id"]), n["bidder"].as_str().unwrap().to_string(), raw(&n["refund"]))
                })
                .collect()
        };
        assert_eq!(ids(&chain, trending, "posts"), vec![id]);
        assert_eq!(ids(&chain, finished, "posts"), Vec::<u64>::new());
        assert_error(
            Social::push_from(&chain, ALICE).settle(id).trace.error,
            "still open",
        );

        // Five minutes before the close, a bid pushes it to ten minutes out.
        wait(&chain, crate::AUCTION_SECONDS - 300);
        credit_social(&chain, token, BOB, 1);
        Social::push_from(&chain, BOB).bid(id, 1, false).get()?;
        // Past the original close, still open, and another bid extends it.
        wait(&chain, 400);
        credit_social(&chain, token, CAROL, 2);
        Social::push_from(&chain, CAROL).bid(id, 2, false).get()?;
        // Each outbid is an event for the account that lost the post.
        chain.finish_block();
        assert_eq!(outbids(&chain, ALICE), vec![(id, "bob".to_string(), 0)]);
        assert_eq!(outbids(&chain, BOB), vec![(id, "carol".to_string(), 1)]);
        assert_eq!(outbids(&chain, CAROL), vec![]);
        wait(&chain, 601);
        credit_social(&chain, token, BOB, 3);
        assert_error(
            Social::push_from(&chain, BOB).bid(id, 3, false).trace.error,
            "has closed",
        );
        assert_eq!(post_json(&chain, id, "nextBid auctionOpen")["auctionOpen"], false);
        assert_eq!(ids(&chain, trending, "posts"), Vec::<u64>::new());
        assert_eq!(ids(&chain, finished, "posts"), vec![id]);

        // Anyone can settle: the final holder gets the post's NFT.
        let nft = Social::push_from(&chain, BOB).settle(id).get()?;
        assert_eq!(Social::push_from(&chain, ALICE).settle(id).get()?, nft);
        let post = post_json(&chain, id, "owner nftId");
        assert_eq!(post["owner"], "carol");
        assert_eq!(raw(&post["nftId"]), nft as u64);
        Ok(())
    }

    #[psibase::test_case(packages("Social"))]
    fn ads_are_contested_for_a_minute_then_run_for_an_hour(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        let id = Social::push_from(&chain, ALICE)
            .post(THREAD, "first".into(), 0, false)
            .get()?;
        let ad = |chain: &Chain| post_json(chain, id, "ad { advertiser state bid nextBid }")["ad"].clone();
        let earned = |chain: &Chain| raw(&post_json(chain, id, "earned")["earned"]);
        let link = Some("https://cats.example".to_string());

        assert_error(
            Social::push_from(&chain, ALICE).set_ad_price(1_0000).trace.error,
            "only social",
        );
        Social::push_from(&chain, Social::SERVICE)
            .set_ad_price(1_0000)
            .get()?;
        assert_error(
            Social::push_from(&chain, BOB)
                .advertise(id, "cats".into(), Some("javascript:alert(1)".into()), 1_0000, false)
                .trace
                .error,
            "http(s) URL",
        );
        assert_error(
            Social::push_from(&chain, BOB)
                .advertise(id, "cats".into(), link.clone(), 9000, false)
                .trace
                .error,
            "the ad price is now 10000",
        );

        // Bob opens a contest at the ad price.
        let bob_before = balance(&chain, token, BOB);
        credit_social(&chain, token, BOB, 1_0000);
        Social::push_from(&chain, BOB)
            .advertise(id, "Buy cats".into(), link.clone(), 1_0000, false)
            .get()?;
        assert_eq!(ad(&chain)["state"], "CONTEST");
        assert_eq!(raw(&ad(&chain)["nextBid"]), 1_1000);
        assert_error(
            Social::push_from(&chain, BOB)
                .advertise(id, "Buy more cats".into(), None, 2_0000, false)
                .trace
                .error,
            "already lead",
        );

        // Carol outbids at 110%. Bob gets all of his bid back.
        credit_social(&chain, token, CAROL, 1_1000);
        Social::push_from(&chain, CAROL)
            .advertise(id, "Dogs are better".into(), None, 1_1000, false)
            .get()?;
        assert_eq!(balance(&chain, token, BOB), bob_before);
        assert_eq!(ad(&chain)["advertiser"], "carol");

        // A quiet minute closes the contest. The ad runs and the slot is taken.
        wait(&chain, 61);
        assert_eq!(ad(&chain)["state"], "LIVE");
        assert_eq!(earned(&chain), 8800);
        credit_social(&chain, token, BOB, 1_0000);
        assert_error(
            Social::push_from(&chain, BOB)
                .advertise(id, "Buy cats".into(), None, 1_0000, false)
                .trace
                .error,
            "taken until",
        );

        // After the hour, the slot is open again. The next contest settles
        // Carol's ad: 80% to the post, 10% to Alice as author.
        wait(&chain, crate::AD_SECONDS);
        assert_eq!(ad(&chain)["state"], "EXPIRED");
        let alice_before = balance(&chain, token, ALICE);
        Social::push_from(&chain, BOB)
            .advertise(id, "Buy cats".into(), None, 1_0000, false)
            .get()?;
        assert_eq!(balance(&chain, token, ALICE), alice_before + 1100);
        wait(&chain, 61);
        assert_eq!(earned(&chain), 8800 + 8000);

        // Proceeds are the NFT holder's, once the auction has closed.
        assert_error(
            Social::push_from(&chain, ALICE).collect(id).trace.error,
            "still open",
        );
        wait(&chain, crate::AUCTION_SECONDS);
        assert_error(
            Social::push_from(&chain, BOB).collect(id).trace.error,
            "only the holder",
        );
        let alice_before = balance(&chain, token, ALICE);
        let collected = Social::push_from(&chain, ALICE).collect(id).get()?;
        assert_eq!(collected, 16_800);
        // Plus her 10% author cut of Bob's ad, paid as it settled.
        assert_eq!(balance(&chain, token, ALICE), alice_before + 16_800 + 1000);
        assert_eq!(earned(&chain), 0);

        // Only social can take an ad down.
        assert_error(
            Social::push_from(&chain, ALICE).remove_ad(id).trace.error,
            "only social",
        );
        Social::push_from(&chain, Social::SERVICE).remove_ad(id).get()?;
        assert!(ad(&chain).is_null());
        Ok(())
    }

    #[psibase::test_case(packages("Social"))]
    fn platform_fees_go_to_the_fee_account(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        let fees = account!("fees");
        chain.new_account(fees).unwrap();
        Tokens::push_from(&chain, fees)
            .setUserConf(BalanceFlags::AUTO_DEBIT.index(), true)
            .get()?;

        assert_error(
            Social::push_from(&chain, ALICE).set_fee_to(fees).trace.error,
            "only social",
        );
        assert_error(
            Social::push_from(&chain, Social::SERVICE)
                .set_fee_to(account!("nobody"))
                .trace
                .error,
            "does not exist",
        );
        assert_error(
            Social::push_from(&chain, Social::SERVICE)
                .set_fee_to(Social::SERVICE)
                .trace
                .error,
            "to itself",
        );
        Social::push_from(&chain, Social::SERVICE)
            .set_fee_to(fees)
            .get()?;

        // Thread fee.
        Social::push_from(&chain, Social::SERVICE)
            .set_thrd_fee(3_0000)
            .get()?;
        credit_social(&chain, token, BOB, 3_0000);
        Social::push_from(&chain, BOB)
            .create_thread(account!("dogs"), "Dogs".into(), "".into(), 3_0000, false)
            .get()?;
        assert_eq!(balance(&chain, token, fees), 3_0000);

        // Posting fee.
        Social::push_from(&chain, Social::SERVICE)
            .set_min_fee(THREAD, 1_0000)
            .get()?;
        credit_social(&chain, token, ALICE, 1_0000);
        let id = Social::push_from(&chain, ALICE)
            .post(THREAD, "first".into(), 1_0000, false)
            .get()?;
        assert_eq!(balance(&chain, token, fees), 4_0000);

        // The rest of a bid after the refund and the author's cut.
        let split = crate::bid_split(1_0000).unwrap();
        credit_social(&chain, token, BOB, split.paid);
        Social::push_from(&chain, BOB)
            .bid(id, split.paid, false)
            .get()?;
        assert_eq!(balance(&chain, token, fees), 4_0000 + split.platform);

        // Account 0 goes back to burning.
        Social::push_from(&chain, Social::SERVICE)
            .set_fee_to(AccountNumber::new(0))
            .get()?;
        credit_social(&chain, token, CAROL, 1_0000);
        Social::push_from(&chain, CAROL)
            .post(THREAD, "burned".into(), 1_0000, false)
            .get()?;
        assert_eq!(balance(&chain, token, fees), 4_0000 + split.platform);
        Ok(())
    }

    #[psibase::test_case(packages("Social"))]
    fn replies_are_free_and_open_at_the_threads_reply_bid(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        let next_bid = |chain: &Chain, id: u64| -> u64 {
            let reply: serde_json::Value = chain
                .graphql(Social::SERVICE, &format!("query {{ post(id: {id}) {{ price nextBid }} }}"))
                .unwrap();
            reply["data"]["post"]["nextBid"]
                .to_string()
                .trim_matches('"')
                .parse()
                .unwrap_or_else(|_| panic!("no nextBid in {reply}"))
        };
        Social::push_from(&chain, Social::SERVICE)
            .set_min_fee(THREAD, 1_0000)
            .get()?;
        credit_social(&chain, token, ALICE, 1_0000);
        let root = Social::push_from(&chain, ALICE)
            .post(THREAD, "root".into(), 1_0000, false)
            .get()?;

        // A reply costs nothing, even with a posting fee in the thread.
        let before = balance(&chain, token, BOB);
        let reply = Social::push_from(&chain, BOB)
            .reply(root, "free".into())
            .get()?;
        assert_eq!(balance(&chain, token, BOB), before);

        // With no reply bid set, the first bid is 1 raw unit.
        assert_eq!(next_bid(&chain, reply), 1);

        assert_error(
            Social::push_from(&chain, ALICE)
                .set_reply_bid(THREAD, 5000)
                .trace
                .error,
            "only social",
        );
        Social::push_from(&chain, Social::SERVICE)
            .set_reply_bid(THREAD, 5000)
            .get()?;
        assert_eq!(next_bid(&chain, reply), 5000);
        // Root posts keep the 130% ladder.
        assert_eq!(next_bid(&chain, root), 1_3000);

        // The author holds the reply, so they cannot make its first bid.
        assert_error(
            Social::push_from(&chain, BOB)
                .bid(reply, 5000, false)
                .trace
                .error,
            "already hold",
        );
        assert_error(
            Social::push_from(&chain, CAROL)
                .bid(reply, 1, false)
                .trace
                .error,
            "the next bid is 5000",
        );

        // The first bid is a platform fee: the author, who paid nothing, gets nothing.
        let bob_before = balance(&chain, token, BOB);
        credit_social(&chain, token, CAROL, 5000);
        Social::push_from(&chain, CAROL)
            .bid(reply, 5000, false)
            .get()?;
        assert_eq!(balance(&chain, token, BOB), bob_before);
        assert_eq!(next_bid(&chain, reply), 6500);

        // From there the ladder pays the holder 110% and the author 10%.
        let carol_before = balance(&chain, token, CAROL);
        credit_social(&chain, token, ALICE, 6500);
        Social::push_from(&chain, ALICE)
            .bid(reply, 6500, false)
            .get()?;
        assert_eq!(balance(&chain, token, CAROL), carol_before + 5500);
        assert_eq!(balance(&chain, token, BOB), bob_before + 500);
        Ok(())
    }

    #[psibase::test_case(packages("Social"))]
    fn a_favor_payment_uses_only_its_own_delivery(chain: Chain) -> Result<(), Error> {
        let token = setup(&chain);
        fund_favor(&chain, token, 10_0000);
        let id = Social::push_from(&chain, ALICE)
            .post(THREAD, "first".into(), 0, false)
            .get()?;

        // Favor credit left by another transaction, e.g. a path_cash with no
        // social action after it.
        push_tx(&chain, vec![favor_delivers(token, 5_0000)])
            .error
            .map_or(Ok(()), |e| Err(Error::msg(e)))?;
        assert_eq!(favor_credit(&chain, token), 5_0000);

        // A free post "paid" through Favor does not get the leftover as change.
        let bob_before = balance(&chain, token, BOB);
        let trace = push_tx(
            &chain,
            vec![
                Social::pack_from(BOB).favor_start(),
                Social::pack_from(BOB).post(THREAD, "free".into(), 0, true),
            ],
        );
        assert!(trace.error.is_none(), "{:?}", trace.error);
        assert_eq!(balance(&chain, token, BOB), bob_before);
        assert_eq!(favor_credit(&chain, token), 5_0000);

        // Nor can a bid be paid from it.
        let trace = push_tx(
            &chain,
            vec![
                Social::pack_from(BOB).favor_start(),
                Social::pack_from(BOB).bid(id, 1, true),
            ],
        );
        assert_error(trace.error, "Favor delivered 0 raw units but 1 are needed");

        // A real Favor payment: Favor delivers 3 for a bid of 1, and the 2
        // left over goes to Bob, not to whoever acts next.
        let trace = push_tx(
            &chain,
            vec![
                Social::pack_from(BOB).favor_start(),
                favor_delivers(token, 3),
                Social::pack_from(BOB).bid(id, 1, true),
            ],
        );
        assert!(trace.error.is_none(), "{:?}", trace.error);
        assert_eq!(balance(&chain, token, BOB), bob_before + 2);
        assert_eq!(favor_credit(&chain, token), 5_0000);
        Ok(())
    }

    #[psibase::test_case(packages("Social"))]
    fn a_favor_payment_must_be_opened_and_used_in_one_transaction(
        chain: Chain,
    ) -> Result<(), Error> {
        let token = setup(&chain);
        fund_favor(&chain, token, 10_0000);

        assert_error(
            Social::push_from(&chain, BOB)
                .post(THREAD, "hi".into(), 0, true)
                .trace
                .error,
            "call favor_start",
        );
        // Opened and not used: the transaction fails, so nothing carries over.
        assert_error(
            Social::push_from(&chain, BOB).favor_start().trace.error,
            "Work not completed",
        );
        assert_error(
            push_tx(
                &chain,
                vec![
                    Social::pack_from(BOB).favor_start(),
                    Social::pack_from(CAROL).favor_start(),
                ],
            )
            .error,
            "already open",
        );
        Ok(())
    }
}
