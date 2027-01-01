//! Whether a call travels over UDP or TCP, and the person's choice between the two.
//!
//! UDP is the normal way: a late packet is skipped. TCP gets through networks that block
//! UDP, but one lost packet holds up everything behind it. LiveKit moves a connection to
//! TCP by itself when UDP fails. A choice made here is sent to LiveKit, which remembers it
//! for the connection, and the connection is then made again, so the call stops for a moment.
//!
//! A call is several connections (sound, sending pictures, receiving them). They move
//! together, and what is reported is the sound's.

use crate::audio::state::SharedAudioEngineState;
use livekit::webrtc::stats::{dictionaries::IceCandidateStats, IceServerTransportProtocol, RtcStats};
use livekit::{ConnectionState, Room, RoomEvent, SimulateScenario};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering::SeqCst},
        Arc, Mutex, Weak,
    },
    time::{Duration, Instant},
};
use tauri::State;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Transport {
    Udp,
    Tcp,
}

/// How the sound of this call travels now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransportReading {
    pub transport: Transport,
    /// Through the server's relay, not straight to its media port.
    pub relayed: bool,
}

static PREFER_TCP: AtomicBool = AtomicBool::new(false);
/// When the person last went back from TCP. The server remembers TCP for a few minutes, so
/// connections made soon after that are told as well.
static BACK_TO_UDP: Mutex<Option<Instant>> = Mutex::new(None);
/// The connections of the call, to move them together.
static ROOMS: Mutex<Vec<Weak<Room>>> = Mutex::new(Vec::new());

/// How long a connection may take to come back before joining fails.
const MOVE_TIMEOUT: Duration = Duration::from_secs(20);
/// Longer than the server remembers.
const REMEMBERED: Duration = Duration::from_secs(10 * 60);
const READ_TIMEOUT: Duration = Duration::from_secs(2);

fn scenario(transport: Transport) -> SimulateScenario {
    match transport {
        Transport::Udp => SimulateScenario::ForceUdp,
        Transport::Tcp => SimulateScenario::ForceTcp,
    }
}

/// Where a new connection has to be moved, if the server would not put it there itself.
fn owed() -> Option<Transport> {
    if PREFER_TCP.load(SeqCst) {
        return Some(Transport::Tcp);
    }
    let back = *BACK_TO_UDP.lock().unwrap();
    back.filter(|at| at.elapsed() < REMEMBERED).map(|_| Transport::Udp)
}

/// Takes on a connection that was just made. When the person chose TCP it is moved there
/// first, before anything is published on it.
pub async fn joined(
    room: Arc<Room>,
    mut events: UnboundedReceiver<RoomEvent>,
) -> Result<(Arc<Room>, UnboundedReceiver<RoomEvent>), String> {
    {
        let mut rooms = ROOMS.lock().unwrap();
        rooms.retain(|room| room.strong_count() > 0);
        rooms.push(Arc::downgrade(&room));
    }
    let Some(transport) = owed() else {
        return Ok((room, events));
    };
    room.simulate_scenario(scenario(transport))
        .await
        .map_err(|error| error.to_string())?;
    // The engine has not started to listen yet. What happens meanwhile is kept for it, in
    // order, except that the connection went away for a moment.
    let (pass, passed) = unbounded_channel();
    let moved = tokio::time::timeout(MOVE_TIMEOUT, async {
        while let Some(event) = events.recv().await {
            match event {
                RoomEvent::Reconnecting => continue,
                RoomEvent::Disconnected { .. } => return false,
                _ => (),
            }
            let back = matches!(event, RoomEvent::Reconnected);
            let _ = pass.send(event);
            if back {
                return true;
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    if !moved {
        let _ = tokio::time::timeout(READ_TIMEOUT, room.close()).await;
        return Err(format!("the connection did not come back over {}", if transport == Transport::Tcp { "TCP. Choose UDP and join again" } else { "UDP" }));
    }
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if pass.send(event).is_err() {
                return;
            }
        }
    });
    Ok((room, passed))
}

fn of(candidate: &IceCandidateStats) -> TransportReading {
    let udp = match candidate.relay_protocol {
        Some(protocol) => matches!(protocol, IceServerTransportProtocol::Udp),
        None => candidate.protocol.eq_ignore_ascii_case("udp"),
    };
    TransportReading {
        transport: if udp { Transport::Udp } else { Transport::Tcp },
        relayed: candidate.relay_protocol.is_some(),
    }
}

/// Reads it from one connection's statistics: the pair libwebrtc says it selected, or the
/// one that carried the most when it does not say.
fn read<'a>(stats: impl Iterator<Item = &'a RtcStats>) -> Option<(u64, TransportReading)> {
    let mut selected = None;
    let mut pairs = HashMap::new();
    let mut locals = HashMap::new();
    for stat in stats {
        match stat {
            RtcStats::Transport(transport) => {
                let id = &transport.transport.selected_candidate_pair_id;
                if !id.is_empty() {
                    selected = Some(id.as_str());
                }
            }
            RtcStats::CandidatePair(pair) => {
                let pair_stats = &pair.candidate_pair;
                let carried = pair_stats.bytes_received + pair_stats.bytes_sent;
                pairs.insert(pair.rtc.id.as_str(), (carried, pair_stats.local_candidate_id.as_str()));
            }
            RtcStats::LocalCandidate(local) => {
                locals.insert(local.rtc.id.as_str(), &local.local_candidate);
            }
            _ => (),
        }
    }
    let (carried, local) = selected
        .and_then(|id| pairs.get(id))
        .or_else(|| pairs.values().filter(|(carried, _)| *carried > 0).max_by_key(|(carried, _)| *carried))?;
    Some((*carried, of(locals.get(local)?)))
}

async fn measure(room: &Room) -> Option<TransportReading> {
    let stats = tokio::time::timeout(READ_TIMEOUT, room.get_stats()).await.ok()?.ok()?;
    // LiveKit sends and receives over one connection when the server can, two otherwise.
    [read(stats.publisher_stats.iter()), read(stats.subscriber_stats.iter())]
        .into_iter()
        .flatten()
        .max_by_key(|(carried, _)| *carried)
        .map(|(_, reading)| reading)
}

/// None outside a call, and until the connection stands.
#[tauri::command]
pub async fn call_transport_get(state: State<'_, SharedAudioEngineState>) -> Result<Option<TransportReading>, String> {
    let Some(room) = crate::audio::state::call_room(&state).await else {
        return Ok(None);
    };
    if room.connection_state() != ConnectionState::Connected {
        return Ok(None);
    }
    Ok(measure(&room).await)
}

/// What the next connections use. With `now`, those of the call are moved as well.
#[tauri::command]
pub async fn call_transport_set(transport: Transport, now: bool) -> Result<(), String> {
    let was_tcp = PREFER_TCP.swap(transport == Transport::Tcp, SeqCst);
    if was_tcp && transport == Transport::Udp {
        *BACK_TO_UDP.lock().unwrap() = Some(Instant::now());
    }
    if !now {
        return Ok(());
    }
    let rooms: Vec<_> = ROOMS.lock().unwrap().iter().filter_map(Weak::upgrade).collect();
    for room in rooms {
        if room.connection_state() != ConnectionState::Connected {
            continue;
        }
        room.simulate_scenario(scenario(transport)).await.map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use livekit::webrtc::stats::{CandidatePairStats, LocalCandidateStats, TransportStats};

    fn pair(id: &str, local: &str, bytes: u64) -> RtcStats {
        let mut stats = CandidatePairStats::default();
        stats.rtc.id = id.into();
        stats.candidate_pair.local_candidate_id = local.into();
        stats.candidate_pair.bytes_sent = bytes;
        RtcStats::CandidatePair(stats)
    }

    fn local(id: &str, protocol: &str, relay: Option<IceServerTransportProtocol>) -> RtcStats {
        let mut stats = LocalCandidateStats::default();
        stats.rtc.id = id.into();
        stats.local_candidate.protocol = protocol.into();
        stats.local_candidate.relay_protocol = relay;
        RtcStats::LocalCandidate(stats)
    }

    fn selected(id: &str) -> RtcStats {
        let mut stats = TransportStats::default();
        stats.transport.selected_candidate_pair_id = id.into();
        RtcStats::Transport(stats)
    }

    #[test]
    fn the_selected_pair_says_how_the_call_travels() {
        let stats = [pair("a", "u", 900), pair("b", "t", 10), local("u", "udp", None), local("t", "tcp", None), selected("b")];
        let (_, reading) = read(stats.iter()).expect("a reading");
        assert_eq!(reading, TransportReading { transport: Transport::Tcp, relayed: false });
    }

    #[test]
    fn without_a_selected_pair_it_is_the_one_that_carried_the_most() {
        let stats = [pair("a", "u", 900), pair("b", "t", 10), local("u", "udp", None), local("t", "tcp", None)];
        assert_eq!(read(stats.iter()).expect("a reading").1.transport, Transport::Udp);
        assert!(read([pair("a", "u", 0), local("u", "udp", None)].iter()).is_none());
    }

    #[test]
    fn a_relay_reached_over_tls_counts_as_tcp() {
        // libwebrtc calls a relayed candidate "udp", after the relay's own side of it.
        let stats = [pair("a", "r", 5), local("r", "udp", Some(IceServerTransportProtocol::Tls)), selected("a")];
        let (_, reading) = read(stats.iter()).expect("a reading");
        assert_eq!(reading, TransportReading { transport: Transport::Tcp, relayed: true });
    }
}
