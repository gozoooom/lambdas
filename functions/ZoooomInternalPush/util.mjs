/** Pure helpers for ZoooomInternalPush (no SDK): schedule time zones + campaign stats. */

/** Offset (ms) of `tz` from UTC at instant `t`. */
export function tzOffset(t, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
}
/** "2026-12-26T09:00" in tz -> UTC ms (null if invalid). */
export function zonedToUtc(local, tz) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(local || "")) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { return null; }
  const guess = Date.parse(`${local.length === 16 ? `${local}:00` : local}Z`);
  let utc = guess - tzOffset(guess, tz);
  utc = guess - tzOffset(utc, tz);
  return utc;
}

export function computeStats(rows, campaign) {
  const live = rows.filter((r) => !r.test);
  const sends = live.filter((r) => r.kind === "send");
  const by = (list, plat) => (plat ? list.filter((r) => r.platform === plat) : list);
  const sentRows = sends.filter((r) => r.status === "sent");
  const sentIds = new Set(sends.map((r) => r.pushId));
  const ev = live.filter((r) => r.kind !== "send" && r.kind !== "delivery");
  const del = live.filter((r) => r.kind === "delivery");
  const block = (plat) => {
    const opened = by(ev, plat).filter((r) => r.kind === "opened");
    const sent = by(sentRows, plat).length;
    const actions = {};
    for (const r of by(ev, plat).filter((x) => x.kind.startsWith("action#"))) actions[r.action || r.kind.slice(7)] = (actions[r.action || r.kind.slice(7)] || 0) + 1;
    return {
      devices: by(sends, plat).length, sent, failed: by(sends, plat).filter((r) => r.status === "failed").length,
      delivered: by(del, plat).filter((r) => r.status === "delivered").length,
      deliveryFailed: by(del, plat).filter((r) => r.status === "failed").length,
      received: by(ev, plat).filter((r) => r.kind === "received").length,
      opened: opened.length, openedUnique: new Set(opened.map((r) => r.userId)).size,
      openRate: sent ? opened.length / sent : null,
      dismissed: by(ev, plat).filter((r) => r.kind === "dismissed").length,
      actions,
    };
  };
  // Opens per hour (UTC hour buckets) for the chart.
  const series = {};
  for (const r of ev.filter((x) => x.kind === "opened")) { const h = String(r.at || "").slice(0, 13); if (h) series[h] = (series[h] || 0) + 1; }
  // Per-recipient table.
  const recipients = new Map();
  for (const s of rows.filter((r) => r.kind === "send")) recipients.set(s.pushId, { pushId: s.pushId, userId: s.userId, label: s.label, platform: s.platform, status: s.status, error: s.error || null, sentAt: s.sentAt, test: !!s.test, tokenRemoved: !!s.tokenRemoved });
  for (const r of rows.filter((x) => x.kind !== "send")) {
    const rec = recipients.get(r.pushId); if (!rec) continue;
    if (r.kind === "delivery") { rec.delivery = r.status; rec.providerResponse = r.providerResponse || null; }
    else if (r.kind.startsWith("action#")) (rec.actions ||= []).push(r.action || r.kind.slice(7));
    else rec[r.kind] = r.at || true;
  }
  return {
    targetedUsers: campaign?.counts?.targetedUsers ?? new Set(sends.map((r) => r.userId)).size,
    total: block(null), ios: block("ios"), android: block("android"),
    opensByHour: Object.entries(series).sort(([a], [b]) => a.localeCompare(b)).map(([hour, n]) => ({ hour: `${hour}:00Z`, opens: n })),
    testSends: rows.filter((r) => r.kind === "send" && r.test).length,
    orphanEvents: ev.filter((r) => !sentIds.has(r.pushId)).length,
    recipients: [...recipients.values()].sort((a, b) => String(a.label).localeCompare(String(b.label))).slice(0, 5000),
  };
}

