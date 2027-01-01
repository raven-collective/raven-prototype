//! Brings the files this device hands over to the people who ask for them.
//!
//! Such a file is not stored on the server, so there is nothing to send ahead. One long
//! poll names every file on offer and answers with the chunks that are wanted now; each is
//! read, sent once and let go by the server as the other person's device takes it.

use super::{
    disk,
    manager::Transfers,
    net::{self, Api, Attempt, Failure},
    priority::Parallel,
    types::*,
    worker::{self, Lane, Meter},
};
use futures_util::{future::BoxFuture, stream::FuturesUnordered, FutureExt, StreamExt};
use reqwest::Method;
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::{atomic::Ordering::Relaxed, Arc},
    time::Duration,
};
use tokio::{sync::Notify, time::Instant};
use tokio_util::sync::CancellationToken;

/// What the server lets one person have on offer.
pub const MAX_OFFERS: usize = 50;
/// Chunks taken on at once: those on their way and those next in line.
const QUEUE: usize = 16;
/// Longer than the server's 25 seconds of waiting until something is wanted.
const POLL: Duration = Duration::from_secs(35);
const SERVER_RECHECK: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct Answer {
    wanted: Vec<Want>,
    ended: Vec<Ended>,
    limited: bool,
}

#[derive(Deserialize)]
struct Want {
    id: String,
    chunks: Vec<usize>,
    digest: bool,
}

#[derive(Deserialize)]
struct Ended {
    id: String,
    state: String,
}

enum Work {
    Chunk(usize),
    Digest,
}

struct Done {
    id: String,
    work: Work,
    /// The chunks' hashes learned on the way, by their place.
    result: Attempt<Vec<(usize, String)>>,
}

/// How one file is going.
#[derive(Default)]
struct Going {
    meter: Meter,
    started: bool,
    lanes: BTreeMap<usize, Arc<Lane>>,
}

async fn poll(api: &Api, body: serde_json::Value, stop: &CancellationToken) -> Attempt<Answer> {
    let request = api
        .request(Method::POST, "/v1/chat/hand-overs/wait")
        .json(&body);
    let response = tokio::time::timeout(POLL, net::send(request, stop, false))
        .await
        .map_err(|_| net::retry_network())??;
    net::json(response, stop).await
}

async fn bring(
    record: &Record,
    index: usize,
    api: &Api,
    stop: &CancellationToken,
    owner: &Transfers,
    lane: &Arc<Lane>,
) -> Attempt<Vec<(usize, String)>> {
    let mut tries = 0;
    loop {
        let priority = &owner.priority;
        let result = {
            let _turn = if priority.active() {
                Some(tokio::select! {
                    _ = stop.cancelled() => return Err(Failure::Cancelled),
                    turn = priority.lane.acquire() => turn.map_err(|_| Failure::Cancelled)?,
                })
            } else {
                None
            };
            worker::put_chunk(record, index, api, stop, Arc::clone(priority), Arc::clone(lane)).await
        };
        match result {
            Ok(hash) => return Ok(vec![(index, hash)]),
            Err(Failure::Retry(_, requested)) => {
                lane.moved.store(0, Relaxed);
                tokio::select! {
                    _ = stop.cancelled() => return Err(Failure::Cancelled),
                    _ = worker::wait(net::backoff(tries, requested)) => (),
                }
                tries += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

/// Says what the whole file adds up to, reading again only what this device has not read
/// since the file was put on offer.
async fn sum_up(mut record: Record, api: &Api, stop: &CancellationToken) -> Attempt<Vec<(usize, String)>> {
    let mut file = disk::open_local(&record.local, false).await?;
    let mut learned = Vec::new();
    for index in 0..record.hashes.len() {
        if record.hashes[index].is_none() {
            let hash = worker::source_hash(&mut file, &record, index, stop).await?;
            learned.push((index, hash.clone()));
            record.hashes[index] = Some(hash);
        }
    }
    disk::unchanged(&record.local, record.stamp.as_ref())?;
    let digest = record.digest().ok_or_else(|| error("io"))?;
    let path = format!("{}/digest", Api::file_path(&record));
    let request = api
        .request(Method::POST, &path)
        .timeout(Duration::from_secs(20))
        .json(&serde_json::json!({ "sha256": digest }));
    net::send(request, stop, true).await?;
    Ok(learned)
}

pub async fn run(owner: Arc<Transfers>, api: Api, stop: CancellationToken, changed: Arc<Notify>) {
    let mut going: HashMap<String, Going> = HashMap::new();
    let mut queue: VecDeque<(String, Work)> = VecDeque::new();
    let mut busy: HashMap<String, (Vec<usize>, bool)> = HashMap::new();
    let mut flying: FuturesUnordered<BoxFuture<'_, Done>> = FuturesUnordered::new();
    let mut asking: Option<BoxFuture<'_, Attempt<Answer>>> = None;
    let mut asked_room = 0;
    let mut hold: Option<Instant> = None;
    let mut held_for = WaitingFor::Network;
    let mut failures = 0;
    let mut parallel = Parallel::default();
    let mut work = None;
    let mut saved = Instant::now();
    let mut tick = tokio::time::interval(worker::TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        if stop.is_cancelled() {
            return;
        }
        let Some(offers) = owner.offered(&api) else {
            return;
        };
        let on_offer = |id: &str| offers.iter().find(|record| record.view.id == id);
        going.retain(|id, _| on_offer(id).is_some());
        queue.retain(|(id, _)| on_offer(id).is_some());

        // Busy only while something moves, so a file nobody has asked for does not count
        // as traffic that slows a call.
        if flying.is_empty() && queue.is_empty() {
            work = None;
        } else if work.is_none() {
            work = Some(owner.priority.begin());
        }

        while flying.len() < parallel.lanes(owner.priority.active()) {
            let Some((id, what)) = queue.pop_front() else {
                break;
            };
            let Some(record) = on_offer(&id).cloned() else {
                continue;
            };
            let (api, stop, owner) = (&api, &stop, &owner);
            let state = going.entry(id.clone()).or_default();
            if !state.started {
                state.started = true;
                state.meter.start(record.done());
            }
            let lane = Arc::new(Lane::default());
            if let Work::Chunk(index) = what {
                state.lanes.insert(index, Arc::clone(&lane));
            }
            flying.push(
                async move {
                    let result = match what {
                        Work::Chunk(index) => bring(&record, index, api, stop, owner, &lane).await,
                        Work::Digest => sum_up(record, api, stop).await,
                    };
                    Done { id, work: what, result }
                }
                .boxed(),
            );
        }

        let taken: usize = busy.values().map(|(chunks, _)| chunks.len()).sum();
        let room = QUEUE.saturating_sub(taken);
        if asked_room == 0 && room > 0 {
            asking = None;
        }
        if asking.is_none() && hold.is_none() {
            asked_room = room;
            let files: Vec<_> = offers
                .iter()
                .map(|record| {
                    let (chunks, hashing) = busy.get(&record.view.id).cloned().unwrap_or_default();
                    serde_json::json!({ "id": record.view.id, "sending": chunks, "hashing": hashing })
                })
                .collect();
            let body = serde_json::json!({ "files": files, "room": room });
            asking = Some(poll(&api, body, &stop).boxed());
        }

        tokio::select! {
            _ = stop.cancelled() => return,
            // Another file on offer, or one taken back: the poll names the wrong ones.
            _ = changed.notified() => asking = None,
            _ = tokio::time::sleep_until(hold.unwrap_or_else(Instant::now)), if hold.is_some() => hold = None,
            answer = async { asking.as_mut().expect("poll").await }, if asking.is_some() => {
                asking = None;
                match answer {
                    Ok(answer) => {
                        failures = 0;
                        for ended in answer.ended {
                            if ended.state == "received" {
                                owner.change_offer(&api, &ended.id, true, |record| {
                                    record.view.status(Status::Complete);
                                    record.view.done_bytes = record.view.size;
                                });
                                if let Some(record) = on_offer(&ended.id).filter(|record| record.staged) {
                                    let _ = disk::remove_stage(&record.local);
                                }
                            } else {
                                owner.drop_offer(&api, &ended.id);
                            }
                        }
                        for want in answer.wanted {
                            let (chunks, hashing) = busy.entry(want.id.clone()).or_default();
                            let count = on_offer(&want.id).map_or(0, |record| record.hashes.len());
                            for index in want.chunks.into_iter().filter(|index| *index < count) {
                                if !chunks.contains(&index) {
                                    chunks.push(index);
                                    queue.push_back((want.id.clone(), Work::Chunk(index)));
                                }
                            }
                            if want.digest && !*hashing {
                                *hashing = true;
                                queue.push_back((want.id.clone(), Work::Digest));
                            }
                        }
                        if answer.limited {
                            held_for = WaitingFor::Limit;
                            hold = Some(Instant::now() + worker::LIMIT_RECHECK);
                        } else {
                            held_for = WaitingFor::Receiver;
                        }
                    }
                    Err(Failure::Cancelled) => return,
                    Err(Failure::Retry(_, requested)) => {
                        held_for = WaitingFor::Network;
                        hold = Some(Instant::now() + net::backoff(failures, requested));
                        failures += 1;
                    }
                    Err(Failure::Fatal(err)) if err.code == "denied" => return,
                    // The server has this turned off for now.
                    Err(Failure::Fatal(_)) => {
                        held_for = WaitingFor::Network;
                        hold = Some(Instant::now() + SERVER_RECHECK);
                    }
                }
            }
            Some(done) = flying.next() => {
                if let Some((chunks, hashing)) = busy.get_mut(&done.id) {
                    match done.work {
                        Work::Chunk(index) => chunks.retain(|chunk| *chunk != index),
                        Work::Digest => *hashing = false,
                    }
                }
                if let (Some(state), Work::Chunk(index)) = (going.get_mut(&done.id), &done.work) {
                    state.lanes.remove(index);
                }
                match done.result {
                    Ok(hashes) => {
                        let save = on_offer(&done.id).is_some_and(|record| {
                            saved.elapsed() >= worker::SAMPLE && worker::worth_saving(record, saved)
                        });
                        if save {
                            saved = Instant::now();
                        }
                        owner.change_offer(&api, &done.id, save, |record| {
                            for (index, hash) in hashes {
                                record.hashes[index] = Some(hash);
                            }
                        });
                    }
                    Err(Failure::Cancelled) => return,
                    // The next poll is told, or asks for it again.
                    Err(Failure::Retry(_, _)) => (),
                    Err(Failure::Fatal(err)) => match err.code.as_str() {
                        "gone" | "stopped" => owner.drop_offer(&api, &done.id),
                        "denied" if on_offer(&done.id).is_some_and(|r| disk::stamp(&r.local).is_ok()) => (),
                        // It can't be handed over any more, so nobody should wait for it.
                        _ => owner.fail_offer(&api, &done.id, err),
                    },
                }
            }
            _ = tick.tick() => {
                let in_call = owner.priority.active();
                for offer in &offers {
                    let id = &offer.view.id;
                    let state = going.entry(id.clone()).or_default();
                    let moving: u64 = state.lanes.values().map(|lane| lane.moved.load(Relaxed)).sum();
                    let done = (offer.done() + moving).min(offer.view.size);
                    let quiet = !state.started || state.meter.quiet(done);
                    let speed = state.meter.speed();
                    if let Some(rate) = state.meter.sample() {
                        if !in_call && !queue.is_empty() {
                            owner.priority.observe(rate);
                            parallel.sample(rate);
                        }
                    }
                    let reason = if state.lanes.is_empty() { held_for } else { WaitingFor::Network };
                    if quiet && offer.view.state == Status::Waiting && offer.view.waiting_for == Some(reason) {
                        continue;
                    }
                    owner.change_offer(&api, id, false, |record| {
                        record.view.done_bytes = done;
                        if quiet {
                            record.view.status(Status::Waiting);
                            record.view.waiting_for = Some(reason);
                        } else {
                            if record.view.state != Status::Running {
                                record.view.status(Status::Running);
                            }
                            record.view.slowed = in_call;
                            record.view.bytes_per_second = speed;
                        }
                    });
                }
            }
        }
    }
}
