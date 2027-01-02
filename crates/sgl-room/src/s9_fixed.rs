//! Only linked into the opted-in libtest binary. No network reset command.
use super::*;
use anyhow::{Context, Result, ensure};
use sgl_transport::Server;
use std::{io::BufRead, path::Path, time::Duration};

pub(super) fn restore(actor: &mut Actor, index: usize) -> Option<(u64, usize)> {
    let base = actor.config.fixture.as_ref()?;
    if actor.rooms.len() != 1 || actor.bindings.len() != 2 || index > 1100 {
        return None;
    }
    let room = actor.rooms.values_mut().next().unwrap();
    // A reset can only follow exactly one new applied card. Cache entries,
    // connections and room identity must survive every reset.
    if !room.fixed
        || room.sinks.len() != 2
        || room.cache.len() != index
        || room.state.room_id != base.room_id
        || room.state.battle_id != base.battle_id
        || room.state.round != base.round
    {
        return None;
    }
    if index == 0 {
        return (room.state == *base).then_some((room.state.revision, room.cache.len()));
    }
    if room.state.revision != base.revision + 2 * index as u64 - 1
        || room.state.enemy.as_ref().map(|enemy| enemy.hp) != Some(54)
        || room.state.players[0].energy != 2
    {
        return None;
    }
    let mut next = base.clone();
    next.revision = room.state.revision + 1;
    room.state = next;
    Some((room.state.revision, room.cache.len()))
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "launched with a private stdin pipe by tests/a-performance/full.mjs --fixed"]
async fn run() -> Result<()> {
    let Ok(mode) = std::env::var("SGL_BENCH_STAGE") else {
        return Ok(());
    };
    let certs = match mode.as_str() {
        "play" | "pairs" => "local-data/certs/quic",
        "trusted" => "local-data/certs/quic-s2-v2/trusted",
        "untrusted" => "local-data/certs/quic-s2-v2/untrusted",
        _ => anyhow::bail!("unknown stage"),
    };
    ensure!(sgl_transport::s9_timing_requested() == (mode == "play"));
    let mut config = RoomConfig::default();
    if matches!(mode.as_str(), "play" | "pairs") {
        let doc: serde_json::Value =
            serde_json::from_slice(&std::fs::read("tests/fixtures/F-NORMAL.json")?)?;
        ensure!(doc["id"] == "F-NORMAL" && doc["ruleset"] == "coop-demo-v1");
        let state: GameState = serde_json::from_value(doc["state"].clone())?;
        ensure!(state.scenario == "normal" && state.revision == 5 && state.players.len() == 2);
        config = config.fixed(state);
    }
    let service = RoomService::spawn_with(config, |actor| {
        if mode == "play" {
            actor.timing = Some(crate::s9::Clock::start());
        }
    });
    let server = Server::bind(4433, Path::new(certs), Duration::from_secs(30))?;
    let (tx, mut rx) = mpsc::channel(1);
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if tx.blocking_send(line).is_err() {
                break;
            }
        }
    });
    let stop = async {
        let mut expected = 0;
        loop {
            let line = rx.recv().await.context("controller gone")?;
            if line == "stop" {
                break;
            }
            ensure!(line == format!("restore {expected}"));
            let (done, ack) = oneshot::channel();
            service
                .inner
                .tx
                .send(Event::RestoreFixture(expected, done))
                .await
                .map_err(|_| anyhow::anyhow!("actor stopped"))?;
            let (revision, cached) = ack.await?.context("fixture or cache invariant failed")?;
            println!("event=restored count={expected} revision={revision} cached={cached}");
            expected += 1;
        }
        service.shutdown().await;
        Ok(())
    };
    server.serve(service.clone(), stop).await
}
