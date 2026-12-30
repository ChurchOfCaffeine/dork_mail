<script lang="ts">
  import { onMount } from "svelte";
  import * as api from "#lib/api/client.ts";
  import { auth } from "#lib/stores/auth.svelte.ts";

  let publicKey = $state("");
  let registration = $state<ServiceWorkerRegistration>();
  let subscription = $state<PushSubscription | null>(null);
  let previews = $state(false);
  let busy = $state(false);
  let unsupported = $state(false);
  let error = $state("");

  onMount(async () => {
    try {
      const settings = await api.pushSettings();
      if (!settings.publicKey) return;
      publicKey = settings.publicKey;
      if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) {
        unsupported = true;
        return;
      }
      const scope = `/push/${encodeURIComponent(auth.email!)}/`;
      const worker = await navigator.serviceWorker.register("/push-worker.js", { scope });
      if (!worker.active && worker.installing) {
        const installing = worker.installing;
        await new Promise<void>((resolve, reject) => {
          installing.onstatechange = () => {
            if (installing.state === "activated") resolve();
            if (installing.state === "redundant") reject(new Error("Could not start notifications."));
          };
        });
      }
      const current = await worker.pushManager.getSubscription();
      if (current && current.endpoint === settings.endpoint && Notification.permission === "granted") {
        subscription = current;
        previews = settings.previews === true;
      }
      registration = worker;
    } catch (err) {
      error = (err as Error).message;
    }
  });

  async function update(enabled: boolean, showPreviews: boolean) {
    if (!registration) return;
    busy = true;
    error = "";
    try {
      if (enabled) {
        if (Notification.permission !== "granted" && await Notification.requestPermission() !== "granted") {
          throw new Error("Allow notifications for Dork Mail in your device or browser settings.");
        }
        if (!subscription) {
          const stale = await registration.pushManager.getSubscription();
          await stale?.unsubscribe();
        }
        const device = subscription ?? await registration.pushManager.subscribe({
          userVisibleOnly: true, applicationServerKey: publicKey,
        });
        await api.savePush(device, showPreviews);
        subscription = device;
        previews = showPreviews;
      } else {
        await api.savePush(null);
        const device = subscription;
        subscription = null;
        previews = false;
        await device?.unsubscribe();
      }
    } catch (err) {
      error = (err as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

{#if publicKey || error}
  <section>
    <h2>New mail notifications</h2>
    {#if registration}
      <p>Notify this device when mail arrives in the inbox for {auth.email}.</p>
      {#if subscription}
        <label>
          <input type="checkbox" checked={previews} disabled={busy}
            onchange={event => { event.currentTarget.checked = previews; update(true, !previews); }} />
          Show sender and subject on the lock screen
        </label>
      {/if}
      <button class="btn btn-primary" disabled={busy} onclick={() => update(!subscription, false)}>
        {busy ? "Saving…" : subscription ? "Turn off notifications" : "Turn on notifications"}
      </button>
    {:else if unsupported}
      <p>On iPhone or iPad, open Dork Mail from the Home Screen. Other devices need a browser that supports Web Push.</p>
    {/if}
    {#if error}<p role="alert">{error}</p>{/if}
  </section>
{/if}

<style>
  section { display: flex; flex-direction: column; align-items: flex-start; gap: 16px; }
  h2 { font-size: 1.125rem; font-weight: 500; }
  p, label { font-size: 0.875rem; }
  p { color: var(--text-muted); }
  [role="alert"] { color: var(--danger); }
</style>
