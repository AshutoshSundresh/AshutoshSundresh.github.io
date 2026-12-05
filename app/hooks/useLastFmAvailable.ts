"use client";

import { useEffect, useState } from 'react';
import { readCache, writeCache } from '../lib/persistentCache';

/**
 * Whether Last.fm will answer at all.
 *
 * They moved the whole API behind a Pro subscription — every method, user.* and
 * chart.* alike, now returns error 33 — so an unsubscribed key gets nothing.
 * The Music card has no content without it, and the button that opens it is
 * hidden rather than leading to an empty card.
 *
 * Returns null until the answer is known, so the caller can render nothing
 * instead of showing a button that is about to disappear.
 */

const CACHE_KEY = 'available';
const OK_TTL = 6 * 60 * 60 * 1000;
/** Shorter, so restoring a subscription or a real outage recovers the same day. */
const DOWN_TTL = 60 * 60 * 1000;

export default function useLastFmAvailable(): boolean | null {
  const [available, setAvailable] = useState<boolean | null>(() =>
    readCache<boolean>(CACHE_KEY)
  );

  useEffect(() => {
    if (available !== null) return;
    let cancelled = false;

    const probe = async () => {
      const apiKey = process.env.NEXT_PUBLIC_LASTFM_API_KEY;
      const user = process.env.NEXT_PUBLIC_LASTFM_USER;
      if (!apiKey || !user) {
        if (!cancelled) setAvailable(false);
        return;
      }
      try {
        const params = new URLSearchParams({
          method: 'user.getRecentTracks',
          user,
          api_key: apiKey.trim(),
          limit: '1',
          format: 'json',
        });
        const data = await fetch(`https://ws.audioscrobbler.com/2.0/?${params}`).then((r) =>
          r.json()
        );
        const ok = !data?.error;
        if (cancelled) return;
        writeCache(CACHE_KEY, ok, ok ? OK_TTL : DOWN_TTL);
        setAvailable(ok);
      } catch {
        if (cancelled) return;
        writeCache(CACHE_KEY, false, DOWN_TTL);
        setAvailable(false);
      }
    };

    probe();
    return () => {
      cancelled = true;
    };
  }, [available]);

  return available;
}
