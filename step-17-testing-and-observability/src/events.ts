import type { Client } from "pg";
import { z } from "zod";
import { forResolvedTenant } from "./db";
import { withObservedSpan } from "./observability";
import type { CreatedOrder } from "./sales";
import {
  createTenantEnvelope,
  resolveTenantContextFromEnvelope,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";
import { type DeliveredDomainEventRecord, getUserStateStub } from "./user-state";

export const DOMAIN_EVENT_TYPES = [
  "order.created",
  "sales.threshold_reached",
] as const;

export const DomainEventTypeSchema = z.enum(DOMAIN_EVENT_TYPES);
export type DomainEventType = z.infer<typeof DomainEventTypeSchema>;

export const EventDeliveryModeSchema = z.enum(["poll", "push", "webhook"]);
export type EventDeliveryMode = z.infer<typeof EventDeliveryModeSchema>;

/**
 * Compact, prompt-injection-safe payload for `order.created`.
 * Carries IDs, totals, and customer display name only (never phone/email/address/payment notes).
 */
export const OrderCreatedPayloadSchema = z.object({
  eventId: z.string(),
  eventType: z.literal("order.created"),
  orgId: z.string(),
  orderId: z.string(),
  totalCents: z.number().int(),
  customerName: z.string(),
  orderDate: z.string(),
  occurredAt: z.string(),
});

/**
 * Compact payload emitted once per company/month when non-cancelled sales reach the configured monthly threshold.
 */
export const SalesThresholdReachedPayloadSchema = z.object({
  eventId: z.string(),
  eventType: z.literal("sales.threshold_reached"),
  orgId: z.string(),
  month: z.string(),
  monthRevenueCents: z.number().int(),
  thresholdCents: z.number().int(),
  occurredAt: z.string(),
});

export const SubscribeEventsInputSchema = z.object({
  eventTypes: z
    .array(DomainEventTypeSchema)
    .min(1, "Select at least one event type.")
    .default(["order.created", "sales.threshold_reached"]),
  deliveryMode: EventDeliveryModeSchema.default("poll"),
  webhookUrl: z
    .string()
    .trim()
    .max(500)
    .optional()
    .describe("HTTPS webhook endpoint URL (only used when deliveryMode is 'webhook')."),
});

export const SubscribeEventsOutputSchema = z.object({
  subscriptionId: z.string(),
  eventTypes: z.array(DomainEventTypeSchema),
  deliveryMode: EventDeliveryModeSchema,
  webhookUrl: z.string().nullable(),
  active: z.boolean(),
});

export const ListRecentEventsInputSchema = z.object({
  eventType: DomainEventTypeSchema.optional(),
  sinceEventId: z.string().trim().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

export const DomainEventRecordSchema = z.object({
  eventId: z.string(),
  eventType: DomainEventTypeSchema,
  orgId: z.string(),
  occurredAt: z.string(),
  payload: z.record(z.string(), z.unknown()),
});

export const ListRecentEventsOutputSchema = z.object({
  events: z.array(DomainEventRecordSchema),
  source: z.enum(["outbox_feed"]),
  suggestedNextAction: z.string().nullable(),
});

export interface EventQueueMessage {
  envelope: TenantEnvelope;
  eventId: string;
}

export interface RecordedOutboxEvent {
  eventId: string;
  eventType: DomainEventType;
  orgId: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}

export const EVENTS_CAPABILITY = {
  deliveryModes: ["poll", "push", "webhook"],
  eventTypes: [...DOMAIN_EVENT_TYPES],
  list: {},
  subscribe: {},
} as const;

function isPrivateOrLocalHostname(hostnameRaw: string): boolean {
  const host = hostnameRaw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  // Reject bare numeric/hex host aliases (e.g. 2130706433 or 0x7f000001).
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return true;
  }

  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  if (host.includes(":")) {
    if (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80") ||
      host.includes("::ffff:")
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Strict SSRF validation for webhook subscribers:
 * HTTPS only, no credentials, non-private/non-local host, and no redirects on delivery.
 */
export function validateWebhookUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "Invalid webhook URL." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Webhook URL must use https://." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Webhook URL must not include embedded credentials." };
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    return {
      ok: false,
      error: "Webhook URL hostname cannot point to localhost or private/link-local addresses.",
    };
  }
  return { ok: true, url: parsed.href };
}

/**
 * Writes `order.created` (and `sales.threshold_reached` if the monthly non-cancelled total
 * crosses the company's threshold for the first time) into `domain_events` and `event_outbox`
 * inside the caller's existing Postgres order transaction.
 */
export async function recordOrderCreatedEventsInTx(
  tx: Client,
  orgId: string,
  order: CreatedOrder,
): Promise<RecordedOutboxEvent[]> {
  const occurredAt = new Date().toISOString();
  const recorded: RecordedOutboxEvent[] = [];

  const orderEventId = `evt-${crypto.randomUUID().slice(0, 12)}`;
  const orderPayload: z.infer<typeof OrderCreatedPayloadSchema> = {
    eventId: orderEventId,
    eventType: "order.created",
    orgId,
    orderId: order.orderId,
    totalCents: order.totalCents,
    customerName: order.customerName,
    orderDate: order.orderDate,
    occurredAt,
  };

  await tx.query(
    `INSERT INTO public.domain_events (org_id, event_id, event_type, payload_json, occurred_at)
     VALUES ($1, $2, 'order.created', $3::jsonb, $4::timestamptz)`,
    [orgId, orderEventId, JSON.stringify(orderPayload), occurredAt],
  );
  await tx.query(
    `INSERT INTO public.event_outbox (org_id, event_id, event_type, payload_json, status)
     VALUES ($1, $2, 'order.created', $3::jsonb, 'pending')`,
    [orgId, orderEventId, JSON.stringify(orderPayload)],
  );
  recorded.push({
    eventId: orderEventId,
    eventType: "order.created",
    orgId,
    occurredAt,
    payload: orderPayload,
  });

  if (order.status !== "cancelled") {
    const monthKey = order.orderDate.slice(0, 7);
    const settingsRes = await tx.query<{ monthly_sales_threshold_cents: number }>(
      `SELECT monthly_sales_threshold_cents
       FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [orgId],
    );
    const thresholdCents =
      settingsRes.rows[0]?.monthly_sales_threshold_cents ?? 100_000;

    const monthTotalRes = await tx.query<{ revenue_cents: number }>(
      `SELECT COALESCE(SUM(total_cents), 0)::int AS revenue_cents
       FROM public.orders
       WHERE org_id = $1
         AND status <> 'cancelled'
         AND TO_CHAR(order_date, 'YYYY-MM') = $2`,
      [orgId, monthKey],
    );
    const monthRevenueCents = monthTotalRes.rows[0]?.revenue_cents ?? 0;

    if (thresholdCents > 0 && monthRevenueCents >= thresholdCents) {
      const thresholdEventId = `evt-${crypto.randomUUID().slice(0, 12)}`;
      const insertThreshold = await tx.query<{ event_id: string }>(
        `INSERT INTO public.monthly_threshold_alerts (
           org_id, month_key, threshold_cents, event_id, month_revenue_cents
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, month_key, threshold_cents) DO NOTHING
         RETURNING event_id`,
        [orgId, monthKey, thresholdCents, thresholdEventId, monthRevenueCents],
      );

      if (insertThreshold.rows.length > 0) {
        const thresholdPayload: z.infer<typeof SalesThresholdReachedPayloadSchema> = {
          eventId: thresholdEventId,
          eventType: "sales.threshold_reached",
          orgId,
          month: monthKey,
          monthRevenueCents,
          thresholdCents,
          occurredAt,
        };

        await tx.query(
          `INSERT INTO public.domain_events (org_id, event_id, event_type, payload_json, occurred_at)
           VALUES ($1, $2, 'sales.threshold_reached', $3::jsonb, $4::timestamptz)`,
          [orgId, thresholdEventId, JSON.stringify(thresholdPayload), occurredAt],
        );
        await tx.query(
          `INSERT INTO public.event_outbox (org_id, event_id, event_type, payload_json, status)
           VALUES ($1, $2, 'sales.threshold_reached', $3::jsonb, 'pending')`,
          [orgId, thresholdEventId, JSON.stringify(thresholdPayload)],
        );
        recorded.push({
          eventId: thresholdEventId,
          eventType: "sales.threshold_reached",
          orgId,
          occurredAt,
          payload: thresholdPayload,
        });
      }
    }
  }

  return recorded;
}

/**
 * Enqueues committed outbox events onto Cloudflare Queues after the Neon transaction succeeds.
 */
export async function enqueueOutboxEvents(
  env: Pick<Env, "EVENTS_QUEUE">,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  events: RecordedOutboxEvent[],
): Promise<void> {
  if (events.length === 0) return;
  await withObservedSpan(
    "queue.events.send",
    { orgId: tenant.orgId, userId: tenant.userId, eventCount: events.length },
    async () => {
      for (const evt of events) {
        await env.EVENTS_QUEUE.send({
          envelope: createTenantEnvelope(tenant, evt.eventId),
          eventId: evt.eventId,
        } satisfies EventQueueMessage);
      }
    },
  );
}

export async function subscribeToCompanyEvents(
  env: Env,
  tenant: TenantContext,
  input: z.infer<typeof SubscribeEventsInputSchema>,
): Promise<
  | { ok: true; subscription: z.infer<typeof SubscribeEventsOutputSchema> }
  | { ok: false; error: string }
> {
  let cleanWebhookUrl: string | null = null;
  if (input.deliveryMode === "webhook") {
    if (!input.webhookUrl) {
      return {
        ok: false,
        error: "webhookUrl is required when deliveryMode is 'webhook'.",
      };
    }
    const checked = validateWebhookUrl(input.webhookUrl);
    if (!checked.ok) {
      return checked;
    }
    cleanWebhookUrl = checked.url;
  }

  const subscriptionId = `sub-${crypto.randomUUID().slice(0, 12)}`;
  const uniqueTypes = Array.from(new Set(input.eventTypes));

  await forResolvedTenant(env, tenant, async (tx) => {
    await tx.query(
      `INSERT INTO public.event_subscriptions (
         org_id, subscription_id, user_id, event_types, delivery_mode, webhook_url, active
       ) VALUES ($1, $2, $3, $4::text[], $5, $6, TRUE)`,
      [
        tenant.orgId,
        subscriptionId,
        tenant.userId,
        uniqueTypes,
        input.deliveryMode,
        cleanWebhookUrl,
      ],
    );
  });

  await getUserStateStub(env, tenant).upsertEventSubscription({
    subscriptionId,
    eventTypes: uniqueTypes,
    deliveryMode: input.deliveryMode,
    webhookUrl: cleanWebhookUrl,
  });

  return {
    ok: true,
    subscription: {
      subscriptionId,
      eventTypes: uniqueTypes,
      deliveryMode: input.deliveryMode,
      webhookUrl: cleanWebhookUrl,
      active: true,
    },
  };
}

export async function unsubscribeCompanyEvents(
  env: Env,
  tenant: TenantContext,
  subscriptionId: string,
): Promise<{ removed: boolean }> {
  const removedDb = await forResolvedTenant(env, tenant, async (tx) => {
    const res = await tx.query<{ subscription_id: string }>(
      `UPDATE public.event_subscriptions
       SET active = FALSE, updated_at = NOW()
       WHERE org_id = $1 AND subscription_id = $2 AND user_id = $3
       RETURNING subscription_id`,
      [tenant.orgId, subscriptionId, tenant.userId],
    );
    return res.rows.length > 0;
  });

  const removedDo = await getUserStateStub(env, tenant).removeEventSubscription(
    subscriptionId,
  );
  return { removed: removedDb || removedDo };
}

export async function listRecentCompanyEvents(
  env: Env,
  tenant: TenantContext,
  input: z.infer<typeof ListRecentEventsInputSchema>,
): Promise<z.infer<typeof ListRecentEventsOutputSchema>> {
  const rows = await forResolvedTenant(env, tenant, async (tx) => {
    let sinceOccurredAt: string | null = null;
    if (input.sinceEventId) {
      const marker = await tx.query<{ occurred_at: Date | string }>(
        `SELECT occurred_at
         FROM public.domain_events
         WHERE org_id = $1 AND event_id = $2
         LIMIT 1`,
        [tenant.orgId, input.sinceEventId],
      );
      if (marker.rows[0]) {
        sinceOccurredAt =
          marker.rows[0].occurred_at instanceof Date
            ? marker.rows[0].occurred_at.toISOString()
            : String(marker.rows[0].occurred_at);
      }
    }

    const res = await tx.query<{
      event_id: string;
      event_type: DomainEventType;
      org_id: string;
      payload_json: Record<string, unknown>;
      occurred_at: Date | string;
    }>(
      `SELECT event_id, event_type, org_id, payload_json, occurred_at
       FROM public.domain_events
       WHERE org_id = $1
         AND ($2::text IS NULL OR event_type = $2::text)
         AND ($3::timestamptz IS NULL OR occurred_at > $3::timestamptz)
       ORDER BY occurred_at DESC, event_id DESC
       LIMIT $4`,
      [tenant.orgId, input.eventType ?? null, sinceOccurredAt, input.limit],
    );
    return res.rows;
  });

  const events = rows.map((r) => ({
    eventId: r.event_id,
    eventType: r.event_type,
    orgId: r.org_id,
    occurredAt:
      r.occurred_at instanceof Date ? r.occurred_at.toISOString() : String(r.occurred_at),
    payload: r.payload_json,
  }));

  const hasThreshold = events.some((e) => e.eventType === "sales.threshold_reached");
  return {
    events,
    source: "outbox_feed",
    suggestedNextAction: hasThreshold
      ? "A monthly sales threshold was reached. Call generate_sales_report to create a detailed review task or get_sales_summary to inspect the month."
      : null,
  };
}

async function deliverWebhookSafe(
  webhookUrl: string,
  event: DeliveredDomainEventRecord,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const checked = validateWebhookUrl(webhookUrl);
  if (!checked.ok) {
    throw new Error(checked.error);
  }

  const res = await fetcher(checked.url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      "x-stockroom-event-id": event.eventId,
      "x-stockroom-event-type": event.eventType,
      "x-stockroom-org-id": event.orgId,
    },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(5000),
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Webhook delivery refused redirect response (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    throw new Error(`Webhook endpoint returned HTTP ${res.status}.`);
  }
}

/**
 * Queue consumer for `EVENTS_QUEUE` (and its DLQ):
 * Re-checks live D1 membership for sender & subscribers, deduplicates per subscriber DO
 * via `event_id`, delivers valid HTTPS webhooks without redirects, and updates `event_outbox`.
 */
export async function handleEventsQueueBatch(
  batch: MessageBatch<EventQueueMessage>,
  env: Env,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const isDlq = batch.queue.endsWith("-dlq");

  for (const msg of batch.messages) {
    const { envelope, eventId } = msg.body ?? {};
    if (!envelope?.orgId || !envelope?.userId || !eventId) {
      msg.ack();
      continue;
    }

    const { tenant, routing } = await resolveTenantContextFromEnvelope(
      env.AUTH_DB,
      envelope,
    );

    if (!tenant) {
      await forResolvedTenant(
        env,
        { orgId: envelope.orgId, ...routing },
        async (tx) => {
          await tx.query(
            `UPDATE public.event_outbox
             SET status = 'failed',
                 attempts = attempts + 1,
                 last_error = 'Sender membership revoked before event delivery.'
             WHERE org_id = $1 AND event_id = $2`,
            [envelope.orgId, eventId],
          );
        },
      ).catch(() => {});
      msg.ack();
      continue;
    }

    if (isDlq) {
      await forResolvedTenant(env, tenant, async (tx) => {
        await tx.query(
          `UPDATE public.event_outbox
           SET status = 'failed',
               last_error = COALESCE(last_error, 'Exhausted delivery retries (DLQ).')
           WHERE org_id = $1 AND event_id = $2`,
          [tenant.orgId, eventId],
        );
      });
      msg.ack();
      continue;
    }

    try {
      const eventAndSubs = await forResolvedTenant(env, tenant, async (tx) => {
        const evtRes = await tx.query<{
          event_id: string;
          event_type: DomainEventType;
          org_id: string;
          payload_json: Record<string, unknown>;
          occurred_at: Date | string;
        }>(
          `SELECT event_id, event_type, org_id, payload_json, occurred_at
           FROM public.domain_events
           WHERE org_id = $1 AND event_id = $2
           LIMIT 1`,
          [tenant.orgId, eventId],
        );
        const evt = evtRes.rows[0];
        if (!evt) return null;

        const subsRes = await tx.query<{
          subscription_id: string;
          user_id: string;
          delivery_mode: EventDeliveryMode;
          webhook_url: string | null;
        }>(
          `SELECT subscription_id, user_id, delivery_mode, webhook_url
           FROM public.event_subscriptions
           WHERE org_id = $1
             AND active = TRUE
             AND $2 = ANY(event_types)`,
          [tenant.orgId, evt.event_type],
        );
        return { evt, subs: subsRes.rows };
      });

      if (!eventAndSubs) {
        msg.ack();
        continue;
      }

      const deliveredRecord: DeliveredDomainEventRecord = {
        eventId: eventAndSubs.evt.event_id,
        eventType: eventAndSubs.evt.event_type,
        orgId: eventAndSubs.evt.org_id,
        payload: eventAndSubs.evt.payload_json,
        occurredAt:
          eventAndSubs.evt.occurred_at instanceof Date
            ? eventAndSubs.evt.occurred_at.toISOString()
            : String(eventAndSubs.evt.occurred_at),
      };

      for (const sub of eventAndSubs.subs) {
        // Re-verify each subscriber is still an active member of this exact company in D1.
        const memberRow = await env.AUTH_DB.prepare(
          "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
        )
          .bind(tenant.orgId, sub.user_id)
          .first<{ role: string }>();
        if (!memberRow?.role) {
          continue;
        }

        const dedup = await getUserStateStub(env, {
          orgId: tenant.orgId,
          userId: sub.user_id,
        }).recordDeliveredEvent(deliveredRecord);

        if (dedup.duplicate) {
          continue;
        }

        if (sub.delivery_mode === "webhook" && sub.webhook_url) {
          await deliverWebhookSafe(sub.webhook_url, deliveredRecord, fetcher);
        }
      }

      await forResolvedTenant(env, tenant, async (tx) => {
        await tx.query(
          `UPDATE public.event_outbox
           SET status = 'published',
               attempts = attempts + 1,
               published_at = COALESCE(published_at, NOW()),
               last_error = NULL
           WHERE org_id = $1 AND event_id = $2`,
          [tenant.orgId, eventId],
        );
      });

      msg.ack();
    } catch (err) {
      const errorMsg =
        err instanceof Error ? err.message : "Failed publishing outbox event.";
      await forResolvedTenant(env, tenant, async (tx) => {
        await tx.query(
          `UPDATE public.event_outbox
           SET attempts = attempts + 1,
               last_error = $3
           WHERE org_id = $1 AND event_id = $2`,
          [tenant.orgId, eventId, errorMsg],
        );
      }).catch(() => {});
      msg.retry();
    }
  }
}

export async function handleEventsExtensionRequest(
  rpc: {
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  },
  env: Env,
  tenant: TenantContext,
): Promise<Response | null> {
  const method = rpc.method;
  const params = rpc.params ?? {};

  if (method === "events/subscribe") {
    const parsed = SubscribeEventsInputSchema.safeParse(params);
    if (!parsed.success) {
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: {
          code: -32602,
          message: parsed.error.issues.map((i) => i.message).join("; "),
        },
      });
    }
    const res = await subscribeToCompanyEvents(env, tenant, parsed.data);
    if (!res.ok) {
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: { code: -32602, message: res.error },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: res.subscription,
    });
  }

  if (method === "events/unsubscribe") {
    const subscriptionId =
      typeof params.subscriptionId === "string" ? params.subscriptionId.trim() : "";
    if (!subscriptionId) {
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: { code: -32602, message: "subscriptionId is required." },
      });
    }
    const res = await unsubscribeCompanyEvents(env, tenant, subscriptionId);
    return Response.json({
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: res,
    });
  }

  if (method === "events/list" || method === "events/poll") {
    const parsed = ListRecentEventsInputSchema.safeParse(params);
    if (!parsed.success) {
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: {
          code: -32602,
          message: parsed.error.issues.map((i) => i.message).join("; "),
        },
      });
    }
    const res = await listRecentCompanyEvents(env, tenant, parsed.data);
    return Response.json({
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: res,
    });
  }

  return null;
}

export async function withEventsCapabilityOnInitialize(
  response: Response,
): Promise<Response> {
  const contentType = response.headers.get("content-type") ?? "";
  const bodyText = await response.text();
  const headers = new Headers(response.headers);

  const patchInitPayload = (obj: unknown): unknown => {
    if (!obj || typeof obj !== "object") return obj;
    const record = obj as Record<string, unknown>;
    const result = record.result as Record<string, unknown> | undefined;
    if (!result || typeof result !== "object") return obj;
    const caps = (result.capabilities ?? {}) as Record<string, unknown>;
    const extensions = (caps.extensions ?? {}) as Record<string, unknown>;
    return {
      ...record,
      result: {
        ...result,
        capabilities: {
          ...caps,
          extensions: {
            ...extensions,
            "io.modelcontextprotocol/events": EVENTS_CAPABILITY,
          },
        },
      },
    };
  };

  if (contentType.includes("text/event-stream")) {
    const patchedLines = bodyText
      .split(/\r?\n/)
      .map((line) => {
        if (!line.startsWith("data: ")) return line;
        const jsonPart = line.slice("data: ".length).trim();
        if (!jsonPart) return line;
        try {
          return `data: ${JSON.stringify(patchInitPayload(JSON.parse(jsonPart)))}`;
        } catch {
          return line;
        }
      })
      .join("\n");
    return new Response(patchedLines, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (contentType.includes("application/json")) {
    try {
      const patched = patchInitPayload(JSON.parse(bodyText));
      return new Response(JSON.stringify(patched), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch {
      // Keep original response if non-JSON.
    }
  }

  return new Response(bodyText, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
