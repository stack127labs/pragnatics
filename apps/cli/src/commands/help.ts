// help: every command with its options.

export const helpCommands: Record<string, () => Promise<void>> = {
  async help() {
    console.log(`Commands
  status                                                Each connector once: the projects using it, keys, cursors, checks
  project add --name NAME [--type website|github] [--time-zone ZONE] [--week-start monday|sunday|saturday]
                                                        The type never changes (default website)
  connector add-umami --project ID [--name NAME] --url URL --website-id ID --api-key-env NAME
    [--hostnames example.com,docs.example.com] [--query-allowlist id,page]
    [--case-sensitive] [--keep-slashes] [--merge-hostnames]
                                                        Page rules (every add-* takes them), for the project's first
                                                        website connector; later ones copy the project's. Without
                                                        --hostnames: the service's own
    [--page-rules project|connector]                    A connector already in Pragnatics with other page rules than
                                                        the project's: keep the project's or use the connector's
    --properties-days DAYS|all                          Optional, days of event properties to copy (default 90; all: all history)
  connector umami-addresses                             Umami connectors added before address checks, to mark once
  connector set-umami-address --connector ID --public-only|--allow-private
                                                        Public only: checked for a public address on every connection
  connector set-umami-credentials --connector ID [--project ID] --api-key-env NAME
  connector add-bing --project ID [--name NAME] --api-key-env NAME [--site-url URL] [--hostnames ...]
    [--page-limit 1000] [--pair-limit 2000]             Bing Webmaster Tools (the site must be verified in Bing)
  connector set-bing --connector ID [--project ID] [--api-key-env NAME] [--page-limit N] [--pair-limit N]
  connector add-gsc --project ID --site SITE --key-env NAME [--name NAME] [--hostnames ...]
    [--inspect-limit 100] [--query-page-limit 50000]    Google Search Console with a service account key (JSON);
                                                        SITE is sc-domain:site.com or https://site.com/
  connector set-gsc --connector ID [--project ID] [--key-env NAME] [--inspect-limit N] [--query-page-limit N]
  connector add-ga4 --project ID --key-env NAME [--property ID] [--name NAME] [--hostnames ...]
    [--split-limit 50000]                               Google Analytics 4 with a service account key (JSON);
                                                        without --property, lists the properties the key can read
  connector set-ga4 --connector ID [--project ID] [--key-env NAME] [--split-limit N] [--bigquery-max-gb N]
  connector check-ga4 --connector ID                    Checks the GA4 BigQuery export (link, daily export, access,
                                                        day tables) with the saved key and keeps the answer
  connector add-pragnatics --project ID [--name NAME] [--hostnames example.com] [--salt-period monthly]
    [--respect-dnt yes|no] [--respect-gpc yes|no]       Pragnatics' own tag: no key; prints the snippet for the site's
                                                        pages. Hostnames (the domains it counts) are needed unless
                                                        the project has them. Salt period: daily, weekly, monthly
                                                        (default) or never. DNT and GPC are counted unless set to yes
  connector set-pragnatics --connector ID [--salt-period P] [--filter-bots yes|no] [--respect-dnt yes|no] [--respect-gpc yes|no]
  connector tag-status --connector ID                   The tag's snippet, hits of the last 24 hours, location database
  connector tag-check --connector ID [--url URL]        Opens the site's page and says why visits may not arrive
  connector add-github --project ID --repo OWNER/NAME [--name NAME] [--token-env NAME]
                                                        A repo in a GitHub project (token optional for public repos)
  connector add-ads --project ID --network adsense|mediavine|ezoic|raptive|gam|mgid|sovrn|freestar
    [--site ID] [--name NAME] [--page-limit 5000] [--hostnames ...]
                                                        An ad network's revenue. The key, from environment variables:
                                                        adsense --refresh-token-env, mediavine --token-env,
                                                        ezoic --api-key-env, raptive --client-id-env --client-secret-env,
                                                        gam --key-env (service account JSON), mgid --client-id --token-env,
                                                        sovrn --publisher-id --api-key-env, freestar --token-env.
                                                        mgid and freestar also need --currency CODE (ISO 4217, e.g. USD):
                                                        their APIs don't say which currency revenue is in.
                                                        Without --site, lists the sites the key can read
  connector set-ads --connector ID [--project ID] [key options as add-ads] [--page-limit N]
  connector set-github --connector ID [--project ID] --token-env NAME | --no-token
                                                        add-* links a connector already in Pragnatics after a live check with
                                                        the given key (no new copy); set-* change that project's key.
                                                        Without --name: "PROJECT SERVICE" (a repo's owner/name for GitHub)
  project page-rules --project ID [--hostnames A,B] [--query-allowlist id,page]
    [--lowercase-paths yes|no] [--merge-slashes yes|no] [--merge-hostnames yes|no]
                                                        Show or change how addresses become pages (all the
                                                        project's website connectors); stored pages are re-counted
  project recount --project ID [--minutes 30]           Re-count stored pages now (the worker does it too)
  retention resume --connector ID                       Go on saving raw rows as totals after retention paused
                                                        itself (a step too large to save in time; status says)
  connector unlink --project ID --connector ID          Remove a connector from a project, with its key (the data stays)
  connector set-primary --project ID --connector ID     The default connector of the project's website analytics answers
  connector delete --connector ID                       Delete a connector no project uses, and all its data
  sync [--connector ID] [--until-done]
  history-copy --connector ID [--estimate-only] [--all] Test run, estimate, then copy all history
                                                        (event properties continue in the background unless --all)
  history-copy status --connector ID                    Progress and time left
  checks --connector ID [--all]                         Show differing UTC days and metric values
  reimport --connector ID --from YYYY-MM-DD [--to YYYY-MM-DD]
    --recover-campaigns                                 Deliberately recover clipped tags beyond automatic limits
  backfill-visits                                       Compute missing summaries in batches
  rejects --connector ID
  stats QUESTION --project ID [--connector ID|NAME] [--range last_30_days | --from DATE --to DATE] [--compare previous|year]
    [--filter country=US,IN] [--filter page^=/blog] [--filter '!group=Blog'] [--filter property.plan=pro]
    QUESTION is overview, over-time [--step day], top --by page|country|... [--key NAME] [--limit N],
    detail --item page^=/blog, event-properties --event NAME, key-events, or capabilities (what each
    connector can show). The project's primary connector answers unless --connector names another.
  group list --project ID                               Page groups (name and ID) with their rules and listed pages
  group add|delete --project ID --name NAME             --name takes a group's name or ID
  group rename --project ID --name NAME --to NEW_NAME
  group rule add|remove --project ID --name NAME --starts-with TEXT | --ends-with TEXT | --contains TEXT
                                                        | --sitemap FILE (every page in that sitemap file)
                                                        | --exclude-starts-with TEXT | --exclude-ends-with TEXT
                                                        | --exclude-contains TEXT | --exclude-page URL
                                                        (exclude rules remove pages, even listed ones)
  group breadcrumbs --project ID --levels 2,3           Make groups from breadcrumb levels (none turns it off)
  group add-pages|remove-pages --project ID --name NAME --page URL [--page URL] | --file PATH (- for stdin)
  group pages --project ID --name NAME [--connector ID|NAME] [--limit N]
                                                        Pages in a group and how each got in
  site read --project ID [--minutes 10] [--origin URL]  Read sitemaps, breadcrumbs and redirects now
  site status --project ID                              What the site reader has read
  analytics status                                      The counting copy stats read (one per connector), and parts waiting
  analytics refresh [--connector ID]                    Rewrite what changed (the worker does this too)
  analytics rebuild --connector ID                      Rewrite a connector's whole counting copy
  analytics unchunk                                     Before running an older release: drop chunked parts (worker stopped)
  setup-code                                            The one-time code for making the first admin
  user list                                             Accounts
  user set-password --email EMAIL [--password-env VAR]  A new starting password (from VAR, else asked for);
                                                        ends their sessions, they must change it at sign-in
  user admin --email EMAIL [--off]                      Make someone an admin, or not
  user delete --email EMAIL                             Delete an account, its keys and app approvals
  member list|add|role|remove --project ID [--email EMAIL] [--role manager|viewer]
  member add --project ID --email EMAIL --role manager|viewer [--name NAME --password-env VAR]
                                                        Adds an account; with a name and a starting password
                                                        (from VAR) makes one, which must change it at sign-in
  audit [--limit 50]                                    Who changed people, keys, apps and projects`);
  },
};
