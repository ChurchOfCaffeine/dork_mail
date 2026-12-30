# Dork Mail

A self-hosted email server for people who thought "how hard could it really be."

Dork Mail hosts mail for one domain on AWS. [Bulwark Lite](https://github.com/bulwarkmail/webmail) is the webmail client. SES handles incoming and outgoing mail, and Lambda runs the JMAP server. There's no host to patch or mail queue to keep running.

[Install Dork Mail](INSTALL.md) · [Enable Web Push](INSTALL.md#enable-web-push) · [Update an installation](#updating-dork-mail) · [Terraform inputs](INSTALL.md#inputs)

## Using Dork Mail

Sign in with your full address or just the part before `@`. Open **Settings → Account → Password and admin** to manage your account, or go directly to `/admin`. If you use multiple accounts, the admin app follows the most recent sign-in.

### Aliases

Give each site its own address, like `newsletter@example.com`. Under **Aliases**, choose a name or generate one. Mail to `newsletter+offers@example.com` reaches the same inbox. Search for the alias to find mail sent to it. Each enabled alias also appears in Bulwark's **From** menu, so you can reply without sharing your primary address.

Disable an alias to drop incoming mail. Delete it to remove it from your list. Dork Mail reserves deleted names for the original owner, even after account deletion, so a new user can't receive password resets meant for someone else. An admin can explicitly release a name.

Admins can manage aliases from **Users**, restrict custom names and set a per-user limit. Only admins can claim [reserved names](shared/src/aliases.ts) like `support` and `postmaster` as aliases.

### New mail notifications

On an installation with [Web Push enabled](INSTALL.md#enable-web-push), open **Notifications** in the sidebar on each device. On iPhone or iPad, open Dork Mail from the Home Screen. Notifications work with the app closed. Tap one to open the message.

By default, the lock screen says "You have new mail". You can show the sender and subject instead. The [ingest Lambda](functions/src/email-ingest/push.ts) skips spam and leaves the message body out of the push. Signing out ends notifications for that session.

### Users and passwords

Admins create mailboxes under **Users**. Users can change their password under **Account**. Changing it revokes all their sessions. Edit display names and signatures in Bulwark's identity settings.

Deleting a user removes their mailbox and account-owned files. Dork Mail keeps inbound attachments and large message bodies that other recipients may share. See the [account and alias API](functions/src/api/auth.ts) for scripted administration.

## How mail moves

```mermaid
flowchart LR
    SES[SES receipt rule] -->|Raw message| S3[(S3)]
    SES -->|Envelope and verdicts| Ingest[Ingest Lambda]
    S3 -->|Read message| Ingest
    Ingest -->|Bodies and attachments| S3
    Ingest -->|Index and mailbox state| DB[(DynamoDB)]
    Ingest -->|Optional Web Push| Device[Device]
    Device --> CloudFront
    CloudFront -->|Webmail and admin| Web[(Web bucket)]
    CloudFront --> Gateway[API Gateway]
    Gateway --> JMAP[JMAP Lambda]
    Gateway --> Admin[Auth and setup Lambdas]
    Admin <--> DB
    JMAP <--> DB
    JMAP <--> S3
    JMAP -->|Send| Outbound[SES]
```

[Inbound delivery](functions/src/email-ingest/handler.ts) uses the SMTP envelope so Bcc and mailing list messages reach the right mailbox. Each mailbox gets one copy, even when both the primary address and an alias appear as recipients. Mail sorts by receipt time. SES spam and virus failures go to Spam, as do DMARC failures when the sender's policy calls for quarantine or rejection.

[The JMAP server](functions/src/jmap/dispatch.ts) supports mail, threads, search, drafts, identities and submission. Clients discover the session at `/.well-known/jmap` and use Stalwart-style token login. Each message belongs to one fixed folder. Clients poll for mailbox changes even when device notifications are on.

[CloudFront](terraform/cloudfront.tf) serves the pinned Bulwark release, the SvelteKit admin app and the APIs on one origin. Lambda uses IAM roles. The [auth service](functions/src/api/auth.ts) issues one-hour access tokens and rotates 30-day refresh tokens. The admin app uses an HttpOnly cookie to get an access token and keeps that token in memory.

### Cost

An open Bulwark tab polls every three seconds. At eight hours a day for 30 days, that's about 288,000 polls before browser throttling. For a lightly used mailbox, check API Gateway requests and CloudWatch log volume as well as SES traffic. [DynamoDB](terraform/dynamo.tf) uses on-demand billing and point-in-time recovery. [S3](terraform/s3.tf) expires raw inbound messages after 90 days. That expiry doesn't delete mail from your inbox.

## Updating Dork Mail

Run these commands from the checkout with the installation's `deploy.json`. Deploy scripts publish the local build, including uncommitted changes.

| Change | Command |
|---|---|
| Lambda code | `pnpm build:functions && pnpm deploy:functions` |
| Admin app or notification worker | `pnpm build:web && pnpm deploy:web` |
| Both | `pnpm build && pnpm deploy:all` |
| [Bulwark release pin](scripts/bulwark-lite.json) | Update the version and ZIP checksum, then run `pnpm deploy:web` with the admin app built. |

Code-only changes need no Terraform apply. For infrastructure changes, use the [same Terraform root](INSTALL.md#deploy) that owns the installation. Refresh `deploy.json` when the deployment outputs change. [Enabling push](INSTALL.md#enable-web-push) changes the web configuration even if the bucket name stays the same.

### Failed deliveries

If the `dork-mail-email-ingest-failed` alarm fires, inspect the ingest Lambda logs and the SQS queue of the same name. After fixing the cause, invoke the ingest function with the queued event's `requestPayload`. Confirm the message reached the mailbox before deleting the queue entry. Replay needs the raw message in `incoming/`, which expires after 90 days.

### Reindexing mail

Run [`pnpm backfill`](functions/scripts/backfill.ts) when upgrading an installation that lacks mailbox counts, user or mail index attributes, or stored attachments. It scans the table in `deploy.json` and can restore attachments while the raw message still exists. You can rerun it. Fresh installs skip this step.

### Local development

`pnpm dev` starts the admin app at `/admin`. The [Vite proxy](web/vite.config.ts) defaults to `localhost:3001`. Set `VITE_API_URL` to override it. The dev server doesn't run Bulwark or the Lambda functions.

## License

Dork Mail uses the [MIT license](LICENSE). [Bulwark Lite](https://github.com/bulwarkmail/webmail) ships unmodified under AGPL-3.0.
