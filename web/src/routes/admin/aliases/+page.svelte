<script lang="ts">
  import { page } from "$app/state";
  import { aliasLocalPartError, generateAliasLocalPart, type AliasPublic, type AliasSettings } from "@dork-mail/shared";
  import * as api from "#lib/api/client.ts";
  import { auth } from "#lib/stores/auth.svelte.ts";
  import { toasts } from "#lib/stores/toast.svelte.ts";
  import PageHeader from "#lib/components/PageHeader.svelte";
  import Icon from "#lib/components/Icon.svelte";

  const domain = (auth.email ?? "").split("@")[1] ?? "";

  // Admins can manage another user's aliases with ?owner=<email>.
  let owner = $derived((auth.isAdmin && page.url.searchParams.get("owner")?.toLowerCase()) || auth.email || "");
  let managingOther = $derived(owner !== auth.email);

  let list = $state<AliasPublic[]>([]);
  let loading = $state(true);
  let loadError = $state("");

  let localPart = $state("");
  let label = $state("");
  let creating = $state(false);
  let createError = $state("");

  let busy = $state<Record<string, boolean>>({});

  // Until settings load, assume the defaults; the server checks again either way.
  let settings = $state<AliasSettings>({ customNames: true, reserved: [], maxPerUser: 0 });
  // A name held back by a deleted alias, which an admin can release.
  let heldBack = $state("");

  let nameError = $derived(
    localPart.trim()
      ? aliasLocalPartError(localPart.trim().toLowerCase(), { reserved: settings.reserved, allowReserved: auth.isAdmin })
      : null,
  );

  api.aliasSettings().then(s => (settings = s)).catch(() => {});

  $effect(() => {
    const target = owner;
    void load(target);
  });

  async function load(target: string) {
    loading = true; loadError = "";
    try {
      list = await api.listAliases(target === auth.email ? undefined : target);
    } catch (e) {
      loadError = (e as Error).message;
    } finally {
      loading = false;
    }
  }

  function track(alias: AliasPublic) {
    const i = list.findIndex(a => a.address === alias.address);
    if (i === -1) list = [alias, ...list];
    else list[i] = alias;
  }

  async function create(e: SubmitEvent) {
    e.preventDefault();
    if (nameError) { createError = nameError; return; }
    createError = ""; heldBack = ""; creating = true;
    const name = localPart.trim().toLowerCase();
    try {
      const alias = await api.createAlias({
        localPart: (settings.customNames && name) || undefined,
        label: label.trim() || undefined,
        owner: managingOther ? owner : undefined,
      });
      track(alias);
      localPart = ""; label = "";
      const copied = await writeClipboard(alias.address);
      toasts.show(copied ? `Created ${alias.address}, copied to clipboard` : `Created ${alias.address}`);
    } catch (err) {
      createError = (err as Error).message;
      if (auth.isAdmin && name && createError.includes("held back")) heldBack = name.includes("@") ? name : `${name}@${domain}`;
    } finally {
      creating = false;
    }
  }

  async function release() {
    const address = heldBack;
    if (!confirm(`Release ${address}? Anyone could then create it, and mail sent to it, such as password resets meant for its old owner, would reach them.`)) return;
    try {
      await api.deleteAlias(address, true);
      heldBack = ""; createError = "";
      toasts.show(`Released ${address}. Create it again now.`);
    } catch (e) {
      toasts.error((e as Error).message);
    }
  }

  async function writeClipboard(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  async function copy(address: string) {
    if (await writeClipboard(address)) toasts.show("Copied");
    else toasts.error("Couldn't copy to the clipboard");
  }

  async function update(alias: AliasPublic, patch: { enabled?: boolean; label?: string }) {
    busy[alias.address] = true;
    try {
      track(await api.updateAlias(alias.address, patch));
    } catch (e) {
      toasts.error((e as Error).message);
    } finally {
      busy[alias.address] = false;
    }
  }

  function editLabel(alias: AliasPublic) {
    const next = prompt(`Note for ${alias.address}`, alias.label ?? "");
    if (next === null || next.trim() === (alias.label ?? "")) return;
    void update(alias, { label: next.trim() });
  }

  async function remove(alias: AliasPublic) {
    const whose = alias.owner === auth.email ? "you" : alias.owner;
    if (!confirm(`Delete ${alias.address}? Mail sent to it will stop arriving. The name stays reserved for ${whose}, so it can be created again later, but not by anyone else.`)) return;
    busy[alias.address] = true;
    try {
      await api.deleteAlias(alias.address);
      list = list.filter(a => a.address !== alias.address);
      toasts.show(`Deleted ${alias.address}`);
    } catch (e) {
      toasts.error((e as Error).message);
    } finally {
      busy[alias.address] = false;
    }
  }

  const createdOn = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
</script>

<PageHeader title={managingOther ? `Aliases for ${owner}` : "Aliases"} />

<div class="scroll">
  <div class="page">
    <form class="card" onsubmit={create}>
      <h2>New alias</h2>
      <p class="hint">
        Mail sent to an alias arrives in {managingOther ? `${owner}'s` : "your"} inbox. Give a different one to each
        site, then disable or delete it if it starts getting spam. Each enabled alias also shows up as an identity in
        the mail app, so replies and new mail can go out from it.
      </p>
      {#if settings.customNames}
      <div class="field">
        <label for="localPart">Name</label>
        <div class="address-input" class:invalid={nameError}>
          <input
            id="localPart"
            type="text"
            bind:value={localPart}
            placeholder="Leave blank to generate one"
            autocapitalize="off"
            autocomplete="off"
            spellcheck="false"
          />
          <span class="domain">@{domain}</span>
          <button type="button" class="icon-btn" onclick={() => (localPart = generateAliasLocalPart())} title="Suggest a name" aria-label="Suggest a name">
            <Icon name="shuffle" size={18} />
          </button>
        </div>
        {#if nameError}<p class="error">{nameError}</p>{/if}
      </div>
      {:else}
        <p class="hint">Alias names are generated, like <code>{generateAliasLocalPart()}@{domain}</code>. Ask an admin if you need a particular name.</p>
      {/if}
      <div class="field">
        <label for="label">Note <span class="optional">(optional)</span></label>
        <input id="label" type="text" bind:value={label} placeholder="Where you're using it, e.g. Acme newsletter" maxlength="200" />
      </div>
      {#if createError}
        <p class="error">{createError}</p>
        {#if heldBack}
          <button type="button" class="btn" onclick={release}>Release {heldBack}</button>
        {/if}
      {/if}
      <button class="btn btn-primary" type="submit" disabled={creating || !!nameError}>
        <Icon name="plus" size={16} /> {creating ? "Creating…" : "Create alias"}
      </button>
    </form>

    <section class="card">
      <h2>{managingOther ? "Their aliases" : "Your aliases"} {#if !loading}<span class="count">{list.length}{settings.maxPerUser ? ` of ${settings.maxPerUser}` : ""}</span>{/if}</h2>
      {#if loading && !list.length}
        <p class="hint">Loading…</p>
      {:else if loadError}
        <p class="error">{loadError}</p>
      {:else if !list.length}
        <p class="hint">No aliases yet.</p>
      {:else}
        <ul class="alias-list">
          {#each list as alias (alias.address)}
            <li class="alias-row" class:disabled={!alias.enabled}>
              <div class="alias-info">
                <span class="address">{alias.address}</span>
                <span class="meta">
                  {#if !alias.enabled}<span class="badge muted-badge">disabled</span>{/if}
                  <button class="note" onclick={() => editLabel(alias)} title="Edit note">
                    {alias.label ?? "Add a note"}
                  </button>
                  <span>· {createdOn(alias.createdAt)}</span>
                </span>
              </div>
              <div class="alias-actions">
                <button class="icon-btn" onclick={() => copy(alias.address)} title="Copy address" aria-label="Copy {alias.address}">
                  <Icon name="copy" size={18} />
                </button>
                <button
                  class="switch"
                  class:on={alias.enabled}
                  role="switch"
                  aria-checked={alias.enabled}
                  aria-label="{alias.enabled ? 'Disable' : 'Enable'} {alias.address}"
                  title={alias.enabled ? "Receiving mail. Click to disable." : "Disabled: mail is dropped. Click to enable."}
                  disabled={busy[alias.address]}
                  onclick={() => update(alias, { enabled: !alias.enabled })}
                ><span></span></button>
                <button class="icon-btn danger" onclick={() => remove(alias)} disabled={busy[alias.address]} title="Delete" aria-label="Delete {alias.address}">
                  <Icon name="trash" size={18} />
                </button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
</div>

<style>
  .scroll { flex: 1; min-height: 0; overflow-y: auto; background: var(--bg-base); }
  .page {
    max-width: 768px;
    margin: 0 auto;
    padding: 24px 24px calc(32px + var(--safe-bottom));
    display: flex;
    flex-direction: column;
    gap: 24px;
  }

  .card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 14px;
    padding: 16px;
    border-radius: var(--radius-lg);
    background: var(--bg-surface);
    border: 1px solid var(--border);
  }
  h2 { font-size: 1.125rem; font-weight: 500; display: flex; align-items: center; gap: 8px; }
  .count { font-size: 0.75rem; font-weight: 400; color: var(--text-muted); background: var(--bg-hover); border-radius: 10px; padding: 1px 7px; }

  .field { width: 100%; display: flex; flex-direction: column; gap: 6px; }
  label { font-size: 0.875rem; font-weight: 500; color: var(--text-primary); }
  .optional { font-weight: 400; color: var(--text-muted); }
  input { width: 100%; height: 40px; padding: 0 12px; font-size: 0.875rem; }
  .hint { font-size: 0.8125rem; color: var(--text-muted); }
  .error { color: var(--danger); font-size: 0.8125rem; }

  .address-input {
    display: flex;
    align-items: center;
    width: 100%;
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
    padding-right: 4px;
  }
  .address-input:focus-within { border-color: var(--border-focus); }
  .address-input.invalid { border-color: var(--danger); }
  .address-input input { flex: 1; min-width: 0; border: none; background: transparent; padding-right: 4px; font-family: var(--font-mono); }
  .address-input input:focus-visible { outline: none; }
  .domain { color: var(--text-muted); font-family: var(--font-mono); font-size: 0.875rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 45%; }

  .alias-list { list-style: none; width: 100%; display: flex; flex-direction: column; margin: 0; padding: 0; }
  .alias-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 0;
    border-top: 1px solid var(--border);
  }
  .alias-row:first-child { border-top: none; }
  .alias-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .address { font-family: var(--font-mono); font-size: 0.875rem; overflow-wrap: anywhere; }
  .alias-row.disabled .address { color: var(--text-muted); text-decoration: line-through; }
  .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 0.75rem; color: var(--text-muted); }
  .note { font-size: 0.75rem; color: var(--text-secondary); text-align: left; }
  .note:hover { color: var(--accent); text-decoration: underline; }
  .muted-badge { background: var(--bg-hover); color: var(--text-muted); }

  .alias-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }

  .switch {
    position: relative;
    width: 44px;
    height: 26px;
    margin: 0 4px;
    flex-shrink: 0;
    border-radius: 99px;
    background: var(--border);
    transition: background 0.2s;
  }
  .switch span {
    position: absolute;
    top: 3px;
    left: 3px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
    transition: transform 0.2s;
  }
  .switch.on { background: var(--success); }
  .switch.on span { transform: translateX(18px); }
  .switch:disabled { opacity: 0.6; }
</style>
