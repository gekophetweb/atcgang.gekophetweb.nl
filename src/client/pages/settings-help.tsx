import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api";
import { Card, PageTitle } from "../ui";

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Card className="space-y-3 text-sm text-zinc-300 [&_h3]:pt-2 [&_h3]:font-semibold [&_h3]:text-zinc-100 [&_li]:pl-1">
      <h2 id={id} className="scroll-mt-24 text-base font-semibold text-zinc-100">
        {title}
      </h2>
      {children}
    </Card>
  );
}

const B = ({ children }: { children: ReactNode }) => <span className="font-medium text-zinc-100">{children}</span>;

export function SettingsHelpPage() {
  const { data: gcal } = useQuery({ queryKey: ["gcal"], queryFn: () => api.get<{ available: boolean }>("/gcal") });
  return (
    <div className="space-y-4">
      <PageTitle
        actions={
          <Link to="/settings" className="rounded-lg bg-zinc-800 px-3 py-2 text-sm hover:bg-zinc-700">
            ← Back to settings
          </Link>
        }
      >
        How settings work
      </PageTitle>

      <Section id="sign-in" title="Sign-in methods">
        <p>You can always sign in with a code sent to your email address. On top of that you can link other accounts and use them to sign in.</p>
        <ol className="list-inside list-decimal space-y-1">
          <li>
            In <B>Settings → Sign-in methods</B>, click <B>Link Google</B> (or Microsoft, Apple, GitHub).
          </li>
          <li>Sign in with that account and approve. You come back to Settings and the account is listed.</li>
        </ol>
        <p>A linked account may use a different email address, such as Apple's "Hide My Email". You can unlink an account as long as you have at least one other way to sign in.</p>
      </Section>

      {gcal?.available && (
        <Section id="google-calendar" title="Google Calendar">
          <p>Keep your concerts and one of your Google calendars in step, so you never enter a concert twice.</p>

          <h3>Connect</h3>
          <ol className="list-inside list-decimal space-y-1">
            <li>
              In <B>Settings → Google Calendar</B>, click <B>Connect Google Calendar</B>.
            </li>
            <li>
              Sign in with Google. If Google says "Google hasn't verified this app", choose <B>Advanced → Go to ATC Gang</B>.
            </li>
            <li>Allow access to your calendars and events. Both permissions are needed.</li>
            <li>
              Back in Settings, pick a calendar and click <B>Use this calendar</B>.
            </li>
          </ol>
          <p>You don't need to sign in to ATC Gang with Google to use this. Any Google account works.</p>

          <h3>Choosing a calendar</h3>
          <ul className="list-inside list-disc space-y-1">
            <li>You sync with one calendar. Only calendars you own or can edit are listed.</li>
            <li>A calendar named "Concerts" is picked for you if you have one. Otherwise nothing is picked.</li>
            <li>
              We recommend a separate calendar just for concerts. If you pick your main calendar, <B>every</B> event in it becomes a concert here,
              so you are asked to confirm.
            </li>
            <li>A calendar can be connected to only one ATC Gang account.</li>
          </ul>

          <h3>What syncs</h3>
          <ul className="list-inside list-disc space-y-1">
            <li>
              <B>From ATC Gang to Google, within seconds:</B> every concert you're in, including concerts friends invited you to.
            </li>
            <li>
              <B>From Google to ATC Gang, every 15 minutes:</B> events you add or change in the calendar. Click <B>Sync now</B> to do it right away.
            </li>
            <li>The first sync reads the whole calendar, past events included. Events that match a concert you already have (same artist, same day) are linked instead of added twice.</li>
            <li>Synced: artist and title, venue and city, start and end time, notes. Not synced: rating, people, setlist, tickets and photos.</li>
            <li>A concert without an end time gets a 3-hour event in Google.</li>
          </ul>

          <h3>Changes and deletions</h3>
          <ul className="list-inside list-disc space-y-1">
            <li>For your own concerts, the newest change wins, wherever you made it.</li>
            <li>For concerts you were invited to, ATC Gang always wins. Edits in Google are overwritten.</li>
            <li>Cancelled or skipped concerts are removed from Google, and come back if you change the status again.</li>
            <li>
              Deleting an upcoming event in Google marks your concert as cancelled. Deleting a past event leaves the concert alone. Either way, the
              concert, its people and its photos are never deleted because of something in Google.
            </li>
          </ul>

          <h3>Change calendar, Reconnect, Disconnect</h3>
          <ul className="list-inside list-disc space-y-1">
            <li>
              <B>Change calendar</B> moves the synced events to the new calendar. Nothing else in the old calendar is touched. If the move is
              interrupted, click <B>Finish moving</B>.
            </li>
            <li>
              <B>Reconnect</B> shows up when Google access has expired or was removed. Click it and sign in with Google again.
            </li>
            <li>
              <B>Disconnect</B> stops syncing. Events in Google and concerts here stay as they are.
            </li>
          </ul>
        </Section>
      )}

      <Section id="storage" title="Storage">
        <p>The bar shows how much space the photos you uploaded take up, out of your limit. Photos others uploaded don't count. When you're full, delete photos you no longer need to make room.</p>
      </Section>

      <Section id="mcp" title="AI connections (MCP)">
        <p>Let Claude or another AI assistant read and update your concerts for you.</p>
        <ol className="list-inside list-decimal space-y-1">
          <li>
            In your AI client, add a connector (MCP server) with the address <code className="text-zinc-100">{window.location.origin}/mcp</code>.
          </li>
          <li>You're sent here to sign in and approve access. No API keys needed.</li>
        </ol>
        <p>
          A connected client can do everything you can. To stop it, click <B>Revoke</B> next to it in Settings.
        </p>
      </Section>

      <Section id="data" title="Your data">
        <ul className="list-inside list-disc space-y-1">
          <li>
            <B>Export all data</B> downloads one zip with your concerts, people, labels and tags as JSON, plus your photos.
          </li>
          <li>
            <B>Delete my account</B>: type DELETE to confirm. Your photos and concerts are removed. Shared concerts you own pass to another
            member. Backups roll off within 14 days. This can't be undone.
          </li>
        </ul>
      </Section>
    </div>
  );
}
