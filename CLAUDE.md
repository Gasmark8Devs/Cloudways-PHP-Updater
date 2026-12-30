# Cloudways PHP Updater

Local, single-user web app that shows and changes the PHP version of each Cloudways app. Plain Node, no dependencies, no build step. See README.md for setup and use.

## Safety

- **Never send a PHP change to the real Cloudways account to test code.** Use `npm test`, or `npm run fake` with `npm run demo`. A real change restarts PHP on a client's live site. Make one only when the user names the app and version.
- **Never print, log or commit the token.** It lives in `.env`. Don't read `.env` into the conversation.
- **This repo is public.** Keep client names, domains, server IPs and IDs out of code, tests, docs, commits and pull requests. `cache.json` and `changes.jsonl` are full of them and must stay git-ignored.
- Someone may be using the app on port 4747 with changes in progress. Don't stop it without asking; test on another port.

## Commands

- `npm test`: end-to-end tests against the fake API. Run before every commit.
- `npm start`: the real app, http://localhost:4747
- `npm run fake` and `npm run demo` (two terminals): the app against the fake API, http://localhost:4748

## Files

- `server.mjs`: Cloudways client, scanning, cache, queue and local API
- `index.html`: the whole page (HTML, CSS and JS)
- `fake-cloudways.mjs`: stand-in Cloudways API for tests and the demo
- `server.test.mjs`: tests

`index.html` is read on every page load but `server.mjs` only at launch, so restart the app after changing the server. New page plus old server can look like "Lost contact".

## Cloudways API

Base URL `https://api.cloudways.com/api/v2`, `Authorization: Bearer <token>`. [Docs](https://developers.cloudways.com/docs). Things learned the hard way:

- An app's real version is `php_version` from `GET /app/get_settings_value?server_id=&app_id=`. This field is **not documented**, so if versions stop showing, look here first. `package_versions.php` in the server settings is only the server default.
- `POST /apps/{app_id}/php/version` takes `server_id`, `old_version` and `version`. It returns an `operation_id` to poll at `GET /operation/{id}`: `is_completed` is `"0"` running, `"1"` done, `"-1"` failed.
- When an operation fails, the first message is generic. The real reason appears a few seconds later, so the app reads it again.
- One operation per server at a time. Otherwise it returns 422 "An operation is already in progress for this server".
- Operations usually take 3 to 5 minutes, and `php_version` shows the old value until then.
- The rate limit is 100 requests a minute per endpoint. `rateLimit` keeps to 90.
- Per-app PHP needs Debian 11 or newer (`is_multi_php_supported`).
- Server and app responses include passwords. Copy only the fields you need into `state`, because all of it goes to the cache and the browser.

## Behaviour to keep

- **Changes are never blindly resent.** Only GETs are retried. The one exception is the 422 above, where Cloudways refused the change outright.
- **One change at a time per server**, in the order added (`startNext`). Before sending, it checks that the app is still on the version the user confirmed.
- **The queue is in memory only.** Restarting drops waiting changes on purpose, so nothing is sent unexpectedly later. Accepted changes are followed again from `changes.jsonl` (`resumeJobs`).
- `job.state` is set last, after the version has been re-read, so the page never shows "completed" with the old version.
- The server listens on 127.0.0.1 only, and checks Host and Origin so other websites can't trigger changes.
- The page builds elements with `el()` and text nodes. Don't put API data in `innerHTML`.
- No new version is preselected, and every change is confirmed.

## Conventions

- Keep it small: no dependencies, framework or build step unless there is a strong reason.
- Any change to scanning, updating or the queue needs a test. If Cloudways behaves in a new way, teach `fake-cloudways.mjs` the same behaviour.
- Update README.md when what the user sees changes.
- Don't add "Generated with Claude Code" lines to pull requests, issues or comments.
