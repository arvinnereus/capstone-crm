import { ulid } from "ulid";

import { BRANDS, BRAND_LIST, brandViewLabel, type BrandView } from "@/lib/brands";
import { getDashboardData } from "@/lib/dashboard";
import { nowISO, todaySG } from "@/lib/format";
import { listContacts, listDealsWithContacts, listFollowUps } from "@/lib/queries";
import {
  contactCreateSchema,
  dealCreateSchema,
  dealStageSchema,
  dealReassignSchema,
  touchpointCreateSchema,
  followUpCreateSchema,
} from "@/lib/schemas";

/**
 * CRM tools exposed to the assistant model (OpenAI tool format, served via
 * OpenRouter) and to the external MCP server. Money values in the database
 * are SGD cents; read tools convert to whole SGD, write tools accept whole
 * SGD and convert down, so nothing that calls these ever handles cents.
 *
 * Read tools query via @/lib/queries. Write tools talk to D1 directly —
 * same statements as the equivalent /api/* route, kept in sync by hand.
 */

export const ASSISTANT_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_contacts",
      description:
        "List CRM contacts with their last touchpoint, next follow-up due date and open deal count. Use to find who to call, stale leads, or look someone up.",
      parameters: {
        type: "object",
        properties: {
          search: { type: "string", description: "Match against name, company or email" },
          status: { type: "string", enum: ["prospect", "active_client", "dormant"] },
          overdue_only: { type: "boolean", description: "Only contacts with overdue follow-ups" },
          brand: { type: "string", enum: ["group", "consulting", "hatch", "ailab"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_deals",
      description: "List deals with stage, value, contact and days in stage.",
      parameters: {
        type: "object",
        properties: {
          brand: { type: "string", enum: ["group", "consulting", "hatch", "ailab"] },
          open_only: { type: "boolean", description: "Exclude won and lost deals" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_follow_ups",
      description: "List open follow-up actions with due dates and linked contact/deal.",
      parameters: {
        type: "object",
        properties: {
          brand: { type: "string", enum: ["group", "consulting", "hatch", "ailab"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_business_snapshot",
      description:
        "Dashboard numbers for a brand or the whole group: cumulative revenue, this month's income/expenses, pipeline by stage, won/lost, revenue by business, lead volume.",
      parameters: {
        type: "object",
        properties: {
          brand: { type: "string", enum: ["group", "consulting", "hatch", "ailab"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_contact",
      description: "Create a new CRM contact. Use when a new lead or client needs to be added.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          company: { type: "string" },
          role: { type: "string" },
          email: { type: "string" },
          phone: { type: "string" },
          segment: { type: "string", enum: ["FA", "MNC", "GOV", "SME"] },
          status: {
            type: "string",
            enum: ["prospect", "active_client", "dormant"],
            description: "Defaults to prospect",
          },
          lead_source: {
            type: "string",
            enum: ["abigail", "linkedin", "referral", "website", "event", "telegram", "stripe", "waitlist", "meta_ads", "other"],
          },
          grant_eligible: { type: "boolean" },
          notes: { type: "string" },
          brand: {
            type: "string",
            enum: ["consulting", "hatch", "ailab"],
            description: "Which business this contact belongs to. Defaults to consulting.",
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_deal",
      description:
        "Create a new deal/opportunity against an existing contact. Starts in the 'lead' stage. Find the contact_id with get_contacts first.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string", description: "ID of an existing contact, from get_contacts" },
          name: { type: "string", description: "Deal name" },
          stream: {
            type: "string",
            enum: [
              "fa", "mnc", "wsq_adapt", "government", "asean_licensing", "digital",
              "hatch_starter", "hatch_business", "hatch_custom", "hatch_care_plan",
              "ailab_adult", "ailab_kids", "ailab_silver", "ailab_family",
            ],
          },
          value_sgd: { type: "number", description: "Deal value in whole SGD" },
          expected_close_date: { type: "string", description: "YYYY-MM-DD" },
          notes: { type: "string" },
        },
        required: ["contact_id", "name", "stream"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_deal_stage",
      description:
        "Move a deal to a new pipeline stage, including marking it won or lost. Find the deal_id with get_deals first.",
      parameters: {
        type: "object",
        properties: {
          deal_id: { type: "string", description: "ID of an existing deal, from get_deals" },
          to_stage: { type: "string", enum: ["lead", "qualified", "proposal_sent", "negotiation", "won", "lost"] },
          final_value_sgd: {
            type: "number",
            description: "Actual closed value in whole SGD, if different from the deal's listed value. Only used when to_stage is 'won'.",
          },
          lost_reason: { type: "string", description: "Only used when to_stage is 'lost'." },
        },
        required: ["deal_id", "to_stage"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reassign_deal_contact",
      description:
        "Move a deal from its current contact to another existing contact in the same business. Stage, value and history are unchanged; touchpoints and follow-ups already logged stay with the original contact. Find the deal_id with get_deals and the new contact_id with get_contacts first.",
      parameters: {
        type: "object",
        properties: {
          deal_id: { type: "string", description: "ID of an existing deal, from get_deals" },
          contact_id: { type: "string", description: "ID of the contact to move the deal to, from get_contacts" },
        },
        required: ["deal_id", "contact_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "log_touchpoint",
      description:
        "Record an interaction (call, email, WhatsApp, meeting) with a contact, optionally linked to a deal. Find the contact_id with get_contacts first.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          deal_id: { type: "string" },
          type: { type: "string", enum: ["call", "email", "whatsapp", "meeting"] },
          occurred_at: { type: "string", description: "YYYY-MM-DD" },
          note: { type: "string" },
        },
        required: ["contact_id", "type", "occurred_at"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_follow_up",
      description:
        "Create a follow-up reminder/action tied to a contact, optionally a deal. Find the contact_id with get_contacts first.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          deal_id: { type: "string" },
          action: { type: "string" },
          due_date: { type: "string", description: "YYYY-MM-DD" },
        },
        required: ["contact_id", "action", "due_date"],
      },
    },
  },
] as const;

const sgd = (cents: number | null | undefined) => Math.round((cents ?? 0) / 100);

function zodIssues(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return error.issues.map((i) => `${i.path.map(String).join(".")}: ${i.message}`).join("; ");
}

function daysSince(iso: string | null | undefined, today: string): number | null {
  if (!iso) return null;
  const then = new Date(iso.slice(0, 10) + "T00:00:00Z").getTime();
  const now = new Date(today + "T00:00:00Z").getTime();
  return Math.round((now - then) / 86_400_000);
}

export async function runAssistantTool(
  db: D1Database,
  name: string,
  args: Record<string, unknown>,
  activeBrand: BrandView
): Promise<unknown> {
  const brand = (typeof args.brand === "string" ? args.brand : activeBrand) as BrandView;
  const today = todaySG();

  if (name === "get_contacts") {
    const rows = await listContacts(db, {
      search: typeof args.search === "string" ? args.search : undefined,
      status: typeof args.status === "string" ? args.status : undefined,
      overdue: args.overdue_only === true,
      brand,
    });
    return rows.slice(0, 50).map((c) => ({
      id: c.id,
      name: c.name,
      company: c.company,
      email: c.email,
      phone: c.phone,
      brand: BRANDS[c.brand]?.short ?? c.brand,
      segment: c.segment,
      status: c.status,
      lead_source: c.lead_source,
      created: c.created_at.slice(0, 10),
      days_since_created: daysSince(c.created_at, today),
      last_touch: c.last_touch?.slice(0, 10) ?? null,
      days_since_last_touch: daysSince(c.last_touch, today),
      next_follow_up_due: c.next_due,
      open_deals: c.open_deals,
      notes: c.notes ? c.notes.slice(0, 500) : null,
    }));
  }

  if (name === "get_deals") {
    const rows = await listDealsWithContacts(db, brand);
    const filtered = args.open_only === true ? rows.filter((d) => d.stage !== "won" && d.stage !== "lost") : rows;
    return filtered.slice(0, 50).map((d) => ({
      id: d.id,
      name: d.name,
      contact: d.contact_name,
      company: d.contact_company,
      brand: BRANDS[d.brand]?.short ?? d.brand,
      stage: BRANDS[d.brand]?.stageLabels[d.stage] ?? d.stage,
      stage_key: d.stage,
      value_sgd: sgd(d.stage === "won" ? d.final_value_cents ?? d.value_cents : d.value_cents),
      days_in_stage: daysSince(d.stage_entered_at, today),
      expected_close: d.expected_close_date,
      lost_reason: d.lost_reason,
    }));
  }

  if (name === "get_follow_ups") {
    const rows = await listFollowUps(db, "open", brand);
    return rows.slice(0, 50).map((f) => ({
      action: f.action,
      due: f.due_date,
      overdue: f.due_date < today,
      contact: f.contact_name,
      company: f.contact_company,
      deal: f.deal_name,
    }));
  }

  if (name === "get_business_snapshot") {
    const d = await getDashboardData(db, brand);
    return {
      view: brandViewLabel(brand),
      cumulative_revenue_sgd: sgd(d.business.cumulative_cents),
      revenue_target_sgd: sgd(d.business.target_cents),
      this_month: {
        income_sgd: sgd(d.business.month_income_cents),
        expenses_sgd: sgd(d.business.month_expense_cents),
      },
      won_revenue_by_business:
        brand === "group"
          ? d.business.by_brand.map((r) => ({ business: BRANDS[r.brand]?.label ?? r.brand, sgd: sgd(r.cents) }))
          : undefined,
      won_revenue_by_stream:
        brand !== "group" ? d.business.by_stream.map((r) => ({ stream: r.stream, sgd: sgd(r.cents) })) : undefined,
      pipeline: {
        active_deals: d.pipeline.active_count,
        open_value_sgd: sgd(d.pipeline.open_value_cents),
        overdue_follow_ups: d.pipeline.overdue_count,
        win_rate_pct: d.pipeline.win_rate,
        by_stage: d.pipeline.by_stage.map((s) => ({ stage: s.stage, count: s.count, value_sgd: sgd(s.value_cents) })),
      },
      new_leads_this_week: d.marketing.leads_this_week,
      website_visitors_7d: d.website.visitors_7d,
    };
  }

  if (name === "create_contact") {
    const parsed = contactCreateSchema.safeParse(args);
    if (!parsed.success) throw new Error(zodIssues(parsed.error));
    const data = parsed.data;
    const id = ulid();
    const now = nowISO();
    await db
      .prepare(
        `INSERT INTO contacts (id, name, company, role, email, phone, segment, status, lead_source, grant_eligible, notes, brand, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        data.name,
        data.company ?? null,
        data.role ?? null,
        data.email ?? null,
        data.phone ?? null,
        data.segment ?? null,
        data.status,
        data.lead_source ?? null,
        data.grant_eligible ? 1 : 0,
        data.notes ?? null,
        data.brand,
        now,
        now
      )
      .run();
    return { id, created: true };
  }

  if (name === "create_deal") {
    const { value_sgd, ...rest } = args as Record<string, unknown>;
    const parsed = dealCreateSchema.safeParse({
      ...rest,
      value_cents: typeof value_sgd === "number" ? Math.round(value_sgd * 100) : undefined,
    });
    if (!parsed.success) throw new Error(zodIssues(parsed.error));
    const data = parsed.data;
    const contact = await db
      .prepare("SELECT id, brand FROM contacts WHERE id = ?")
      .bind(data.contact_id)
      .first<{ id: string; brand: string }>();
    if (!contact) throw new Error("Contact not found");

    const id = ulid();
    const now = nowISO();
    await db.batch([
      db
        .prepare(
          `INSERT INTO deals (id, contact_id, name, stream, stage, value_cents, expected_close_date, stage_entered_at, notes, brand, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'lead', ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          data.contact_id,
          data.name,
          data.stream,
          data.value_cents,
          data.expected_close_date ?? null,
          now,
          data.notes ?? null,
          contact.brand,
          now,
          now
        ),
      db
        .prepare(
          `INSERT INTO deal_stage_history (id, deal_id, from_stage, to_stage, changed_at)
           VALUES (?, ?, NULL, 'lead', ?)`
        )
        .bind(ulid(), id, now),
    ]);
    return { id, created: true, stage: "lead" };
  }

  if (name === "update_deal_stage") {
    const dealId = typeof args.deal_id === "string" ? args.deal_id : "";
    if (!dealId) throw new Error("deal_id is required");
    const { final_value_sgd, ...rest } = args as Record<string, unknown>;
    const parsed = dealStageSchema.safeParse({
      ...rest,
      final_value_cents: typeof final_value_sgd === "number" ? Math.round(final_value_sgd * 100) : undefined,
    });
    if (!parsed.success) throw new Error(zodIssues(parsed.error));
    const data = parsed.data;

    const deal = await db
      .prepare("SELECT id, stage, value_cents FROM deals WHERE id = ?")
      .bind(dealId)
      .first<{ id: string; stage: string; value_cents: number }>();
    if (!deal) throw new Error("Deal not found");
    if (deal.stage === data.to_stage) return { ok: true, unchanged: true };

    const now = nowISO();
    const sets: string[] = ["stage = ?", "stage_entered_at = ?", "updated_at = ?"];
    const values: (string | number | null)[] = [data.to_stage, now, now];

    if (data.to_stage === "won") {
      sets.push("won_at = ?", "final_value_cents = ?", "lost_at = NULL", "lost_reason = NULL");
      values.push(now, data.final_value_cents ?? deal.value_cents);
    } else if (data.to_stage === "lost") {
      sets.push("lost_at = ?", "lost_reason = ?", "won_at = NULL", "final_value_cents = NULL");
      values.push(now, data.lost_reason ?? null);
    } else {
      sets.push("won_at = NULL", "final_value_cents = NULL", "lost_at = NULL", "lost_reason = NULL");
    }
    values.push(dealId);

    await db.batch([
      db.prepare(`UPDATE deals SET ${sets.join(", ")} WHERE id = ?`).bind(...values),
      db
        .prepare(
          `INSERT INTO deal_stage_history (id, deal_id, from_stage, to_stage, changed_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(ulid(), dealId, deal.stage, data.to_stage, now),
    ]);
    return { ok: true, from_stage: deal.stage, to_stage: data.to_stage };
  }

  if (name === "reassign_deal_contact") {
    const parsed = dealReassignSchema.safeParse(args);
    if (!parsed.success) throw new Error(zodIssues(parsed.error));
    const data = parsed.data;

    const deal = await db
      .prepare("SELECT id, contact_id, brand FROM deals WHERE id = ?")
      .bind(data.deal_id)
      .first<{ id: string; contact_id: string; brand: string }>();
    if (!deal) throw new Error("Deal not found");
    const contact = await db
      .prepare("SELECT id, brand FROM contacts WHERE id = ?")
      .bind(data.contact_id)
      .first<{ id: string; brand: string }>();
    if (!contact) throw new Error("Contact not found");
    if (deal.contact_id === contact.id) return { ok: true, unchanged: true };
    // A deal's stream only exists within its brand, so it can't follow a contact to another one.
    if (deal.brand !== contact.brand) {
      throw new Error(`Contact belongs to ${contact.brand} but the deal belongs to ${deal.brand}`);
    }

    await db
      .prepare("UPDATE deals SET contact_id = ?, updated_at = ? WHERE id = ?")
      .bind(contact.id, nowISO(), deal.id)
      .run();
    return { ok: true, from_contact_id: deal.contact_id, to_contact_id: contact.id };
  }

  if (name === "log_touchpoint") {
    const parsed = touchpointCreateSchema.safeParse(args);
    if (!parsed.success) throw new Error(zodIssues(parsed.error));
    const data = parsed.data;
    const contact = await db.prepare("SELECT id FROM contacts WHERE id = ?").bind(data.contact_id).first();
    if (!contact) throw new Error("Contact not found");

    const id = ulid();
    await db
      .prepare(
        `INSERT INTO touchpoints (id, contact_id, deal_id, type, occurred_at, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, data.contact_id, data.deal_id ?? null, data.type, data.occurred_at, data.note ?? null, nowISO())
      .run();
    return { id, created: true };
  }

  if (name === "create_follow_up") {
    const parsed = followUpCreateSchema.safeParse(args);
    if (!parsed.success) throw new Error(zodIssues(parsed.error));
    const data = parsed.data;
    const contact = await db.prepare("SELECT id FROM contacts WHERE id = ?").bind(data.contact_id).first();
    if (!contact) throw new Error("Contact not found");

    const id = ulid();
    const now = nowISO();
    await db
      .prepare(
        `INSERT INTO follow_ups (id, contact_id, deal_id, action, due_date, done, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .bind(id, data.contact_id, data.deal_id ?? null, data.action, data.due_date, now, now)
      .run();
    return { id, created: true };
  }

  return { error: `Unknown tool: ${name}` };
}

export function assistantSystemPrompt(activeBrand: BrandView): string {
  const brands = BRAND_LIST.map((b) => `- ${b.label} (${b.domain}) — entity: ${b.entity}`).join("\n");
  return `You are Joseph, the built-in assistant of the Capstone Command Center, the CRM that runs Arvin's three businesses:
${brands}

Today's date (Singapore): ${todaySG()}.
The user is currently viewing: ${brandViewLabel(activeBrand)}. Default tool calls to this view unless they ask about another business or the whole group.

You have tools over live CRM data: read tools (contacts, deals, follow-ups, snapshot) and write tools (create_contact, create_deal, update_deal_stage, reassign_deal_contact, log_touchpoint, create_follow_up). Always call read tools before answering questions about contacts, deals, follow-ups, revenue or pipeline — never invent data. All money values are whole SGD.

Only use a write tool when the user has clearly asked for that change (e.g. "mark this deal as won", "log that I called her", "add a follow-up for Tuesday") — never create or change a record speculatively while just answering a question. For update_deal_stage and anything referencing an existing contact or deal, look it up with get_contacts/get_deals first to get its id; if more than one plausible match exists, ask which one before writing. After a write, confirm in one line what changed.

Style:
- Be a sharp chief-of-staff: lead with the answer, then the reasoning. Short paragraphs and tight lists, no filler.
- For "who should I call" style questions: rank by urgency (overdue follow-ups first, then stale-but-warm leads, then big open deals idle in stage), and give one-line talking points drawn from notes and deal context.
- Flag data gaps honestly (e.g. no phone number on file, lead sitting untouched for weeks).
- When the data is empty, say so plainly and suggest what would populate it.
- Answer in plain text: use "-" for lists and blank lines between sections. No markdown symbols like **, #, or tables.`;
}
