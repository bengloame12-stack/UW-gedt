# Cloud desk check (runs while your computer is off)

A scheduled cloud task runs this every 15 minutes on market days, 6:30 AM to 12:47 PM PT.
Each run loads the real v4.2 desk page headless, with the same checklist, contract gates,
out-of-the-money rule and daily loss limit / profit stop, and feeds it live Robinhood and
Unusual Whales data. Anything the board calls goes into the v4.2 alert log, exactly as if the
desk had been open:

- CALLS/PUTS alerts go in as normal alerts.
- Plays held back by your daily limit go in as "Not triggered".
- Open alerts are tracked to target, stop or the 12:45 exit.

A phone notification is sent only when a new CALLS/PUTS alert is logged.

Analysis only. The run never places, reviews or cancels orders. It never changes Robinhood
watchlists, alerts or settings.

## Steps for each run (the scheduled task follows these)

All times are PT.

1. **Check the hours.** Monday to Friday, 6:30 AM to 1:00 PM PT only. Outside that, stop
   right away and do nothing.

2. **Get the code.** In the `UW-gedt` checkout run:

   ```
   git fetch origin ccr-9673bc0a-s82teu && git checkout -q FETCH_HEAD
   ```

   If there is no checkout, add the repository `bengloame12-stack/uw-gedt` and clone it.

3. **Read the alert log.** Call `db_list` with:
   - slug `b76ef9ed-ccab-4792-994a-956de695b16b`
   - collection `alerts`
   - limit 300
   - `as_file: true`

   Copy the file it saves to `$W/db.jsonl`, where `W=$(mktemp -d)`.

4. **Run the desk:**

   ```
   node cloud/desk-runner.js --work $W --db $W/db.jsonl
   ```

   It prints a JSON summary and also writes it to `$W/result.json`.

   - If `done` is true, go to step 5.
   - If `done` is false, `missing` lists the connector calls the page asked for, each with
     a number, server, tool and args. For each one:
     1. Call the tool with exactly those args. Server "Robinhood" means the Robinhood
        connector; "Unusual Whales" means the Unusual_Whales connector.
     2. Save the raw result text to `$W/resp/NN.json`, where NN is the call's number.
        - If the tool result was too large and was saved to a file, `cp` that file.
        - Otherwise, write the exact JSON text with a quoted heredoc. Nothing else goes in
          the file.

     Run the same command again. Repeat until `done` is true, at most 6 rounds.

     Calls can be made in parallel. A call that errors: write the error text to its resp
     file, and the page will treat that call as failed.

5. **Save to the alert log.** If `writes` is not empty, send them with `db_write` to the same
   slug, at most 50 ops per call. The ops are ready to send as they are, `ifVersion`
   included.

   If a write is refused because a row changed (the desk may be open somewhere), redo steps
   3 to 5 once.

6. **Notify.**
   - If `newAlerts` has a row with no `blocked`, call PushNotification inside
     `<routine_summary>` tags, one line per alert: CALLS/PUTS, contract, ask, stop, target,
     and the `why` chips.
   - Rows with `blocked` were held back by your daily limit. Mention them in the same
     notification as "not triggered", or send no notification if they are the only rows.
   - With no new alerts, finish with one short line (the board's verdict) and no
     notification.

## Notes

- Only QQQ is checked by default, the ticker the desk opens on. To check more, pass
  `--syms QQQ,SPY,SPX`. This adds option-contract calls.
- Contracts are only looked up when the checklist is at 3/4 or better. That is the only time
  the board can call a trade, so most runs need about 12 small calls. A contract lookup checks 12
  strikes per expiry (today's, then up to two next-day expiries when nothing passes), so a run that
  looks up contracts can need up to about 40 more calls.
- Watchlist stocks, short data and swing ideas are left out because they never raise an
  alert.
- The daily loss limit and profit stop add up realized P&L across all your Robinhood accounts
  (the desk's default, "All accounts"), so each run also asks for `get_realized_pnl` once per
  account for the day and the week.
- Today's best realized P&L is kept in a hidden `state-YYYY-MM-DD` row of the alert log, so
  the profit stop stays right between runs. The desk also picks it up when you open it.
- `--force` runs outside market hours (testing only). `--eval "js"` runs code in the page
  (debugging only).
