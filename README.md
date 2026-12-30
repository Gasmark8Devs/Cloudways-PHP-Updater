# Cloudways PHP Updater

A small local app that lists every app on every Cloudways server with its PHP version, and lets you change the version one app at a time.

It runs on your own computer and is only reachable from there. There is nothing to install beyond Node.

> **Updates are real.** They change live client sites straight away and restart PHP, so expect a few seconds of downtime. Try the staging app first, and take a backup if the site matters.

## Set up

You need [Node](https://nodejs.org) 24.2 or newer, and a Cloudways access token.

1. Clone the repo:

   ```
   git clone https://github.com/Gasmark8Devs/Cloudways-PHP-Updater.git
   cd Cloudways-PHP-Updater
   ```

2. Get a token. Only the Cloudways account owner can create one: profile menu > API Integration > Create Access Token.
   - **Read-Only** is enough to look at versions.
   - **Full Access**, or **Limited Access** that includes the PHP version endpoint, is needed to change them.
3. Copy `.env.example` to `.env` and paste the token after `CLOUDWAYS_TOKEN=`, without quotes. Git ignores `.env`; never commit it or share it in chat.
4. Start the app, then open http://localhost:4747

   ```
   npm start
   ```

The first launch reads every server in turn. Cloudways' rate limit allows about 90 apps a minute, so 400 apps takes around five minutes. If it is interrupted, it carries on at the next launch.

## Use it

- **Start page:** one line per server. Click a server to see only its apps. Searching or choosing a PHP version finds apps across all servers.
- **Change a version:** choose the new version, click **Update**, and confirm. A change usually takes 3 to 5 minutes, and the Cloudways dashboard shows the old version until it finishes.
- **Queue:** Cloudways allows one operation per server at a time, so changes on the same server wait their turn. You can cancel one until it is sent. Different servers run at the same time. If one change fails, the queue moves on to the next.
- **Rescan:** versions come from a saved copy, so rescan a server after changing PHP in the Cloudways dashboard. Changes made in this app are saved automatically.
- **Activity log:** open it on the page, or watch the console, to see each step and any errors.

After a change, open the site and click around. "Completed" means PHP was switched, not that the site is happy on the new version. To roll back, change it back to the old version, which is in the activity log and `changes.jsonl`.

### Stopping the app

Press Ctrl+C in its window. Closing the window can leave it running in the background.

You can close the browser tab at any time. Stopping the app drops changes that are still queued. A change Cloudways has already accepted carries on, and the app picks it up again at the next launch.

## Troubleshooting

| Problem | What to do |
|---|---|
| `Port 4747 is in use` | The app is already running. Try http://localhost:4747. To stop a lost copy on Windows, run `Get-NetTCPConnection -State Listen -LocalPort 4747` in PowerShell, check that the `OwningProcess` is this app, then `Stop-Process -Id <number>`. |
| `Missing CLOUDWAYS_TOKEN` | Create `.env` as described in Set up. |
| `Cloudways 401` | The token is wrong or no longer valid. Create a new one. |
| `Cloudways 403` | The token's access level does not allow this. Updating needs more than Read-Only. |
| `An operation is already in progress for this server` | Nothing to do. The app keeps trying for up to 30 minutes. |
| `Version mismatch` | The app is already on a different version from the one shown. Rescan the server. |
| The page says it lost contact | The app has stopped. Start it again and reload the page. |

## Files it writes

Both stay on your computer and are ignored by git, because they contain client names and domains.

- `cache.json`: the saved list of servers and apps. Delete it to force a full scan.
- `changes.jsonl`: a record of every change made with this copy of the app. Each person's copy has its own.

## Work on it

See [CLAUDE.md](CLAUDE.md) for how the code works and what to watch out for. It is written for Claude Code and is just as useful to people.

To try the app without touching the real account, run these in two terminals and open http://localhost:4748

```
npm run fake
npm run demo
```

`npm test` also uses the fake Cloudways, never the real one.
