"use server";

import { validateAttachments } from "@/lib/enquiry-attachments";
import { z } from "zod";
import { headers } from "next/headers";
import { Resend } from "resend";
import { createAdminClient } from "@/lib/supabase/admin";
import { logActivity } from "@/lib/supabase/logging";
import { getSettings } from "@/lib/settings.server";

const schema = z.object({
  attachments: z.array(z.object({ filename: z.string().max(120), content: z.string().max(266664) })).max(3).default([]),
  name: z.string().trim().min(1).max(120),
  business: z.string().trim().max(160).optional().or(z.literal("")),
  phone: z.string().trim().min(6).max(40),
  email: z.string().trim().email().max(255),
  suburb: z.string().trim().min(1).max(160),
  need: z.string().trim().max(80).optional().or(z.literal("")),
  mode: z.string().trim().max(80).optional().or(z.literal("")),
  startDate: z.string().trim().max(60).optional().or(z.literal("")),
  duration: z.string().trim().max(120).optional().or(z.literal("")),
  product: z.string().trim().max(255).optional().or(z.literal("")),
  volume: z.string().trim().max(120).optional().or(z.literal("")),
  power: z.string().trim().max(120).optional().or(z.literal("")),
  access: z.array(z.string().max(40)).max(10).default([]),
  message: z.string().trim().max(2000).optional().or(z.literal("")),
});

export type EnquiryInput = z.input<typeof schema>;

export async function submitEnquiry(input: EnquiryInput) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return { error: "Please check the form and try again." };
  }
  const d = parsed.data;
  const fields = [d.name, d.business, d.phone, d.suburb, d.need, d.mode, d.startDate, d.duration, d.product, d.volume, d.power, ...d.access, d.message];
  if (fields.some(value => /(?:https?\s*[:：]|www\s*[.．]|(?:^|[\s(/])(?:[a-z0-9-]+\.)+[a-z]{2,24}(?:[/:?#]|\b))/i.test(String(value || '').normalize('NFKC')))) {
    const requestHeaders = await headers();
    console.warn('contact_security_rejected_external_link', requestHeaders.get('x-vercel-forwarded-for') || 'unknown');
    return { error: "Please remove website links from your enquiry and contact us directly to share project documents." };
  }
  try { d.attachments = validateAttachments(d.attachments); }
  catch { return { error: "Invalid photos. Please select the photos again." }; }

  try {
    const supabase = createAdminClient();
    const { error } = await supabase.from("messages").insert({
      name: d.name,
      business: d.business || null,
      phone: d.phone,
      email: d.email,
      suburb: d.suburb,
      need: d.need || null,
      mode: d.mode || null,
      start_date: d.startDate || null,
      duration: d.duration || null,
      product: d.product || null,
      volume: d.volume || null,
      power: d.power || null,
      access: d.access,
      message: d.message || null,
      status: "new",
    });

    if (error) return { error: "Could not send your enquiry. Please call us." };

    await logActivity(
      "create",
      "messages",
      `New enquiry from ${d.name} (${d.email})`,
      undefined,
      d.email
    );

    const notified = await sendNotificationAndAcknowledgement(d);
    if (d.attachments.length && !notified) return { error: "Your enquiry was saved, but photos could not be sent. Please call 1300 561 030 to arrange sending them." };

    return {};
  } catch {
    return { error: "Could not send your enquiry. Please call us." };
  }
}

type Enquiry = z.infer<typeof schema>;

async function sendNotificationAndAcknowledgement(d: Enquiry) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  const settings = await getSettings();
  const to = process.env.CONTACT_NOTIFY_EMAIL || settings.email;

  if (!apiKey || !from) {
    console.warn(
      "Enquiry email skipped: RESEND_API_KEY or RESEND_FROM_EMAIL not set."
    );
    return false;
  }

  const rows: [string, string][] = [
    ["Name", d.name],
    ["Business", d.business || "—"],
    ["Phone", d.phone],
    ["Email", d.email],
    ["Suburb", d.suburb],
    ["Need", d.need || "—"],
    ["Hire / Buy", d.mode || "—"],
    ["Start date", d.startDate || "—"],
    ["Duration", d.duration || "—"],
    ["Product", d.product || "—"],
    ["Volume", d.volume || "—"],
    ["Power", d.power || "—"],
    ["Access", d.access.length ? d.access.join(", ") : "—"],
    ["Message", d.message || "—"],
  ];

  const internalHtml = `
    <h2 style="margin:0 0 12px">New Enquiry — ${escapeHtml(d.name)}</h2>
    <table style="border-collapse:collapse;width:100%;max-width:560px;font-family:Arial,sans-serif;font-size:14px">
      ${rows
        .map(
          ([label, value]) =>
            `<tr>
              <td style="padding:8px;border:1px solid #e5e7eb;font-weight:bold;background:#f8fafc;white-space:nowrap">${label}</td>
              <td style="padding:8px;border:1px solid #e5e7eb">${
                label === "Email"
                  ? `<a href="mailto:${escapeHtml(value)}">${escapeHtml(value)}</a>`
                  : escapeHtml(value)
              }</td>
            </tr>`
        )
        .join("")}
    </table>
  `;

  const firstName = escapeHtml(d.name.split(/\s+/)[0] || d.name);
  const customerHtml = `
    <p>Hi ${firstName},</p>
    <p>Thanks — we've received your enquiry and we'll be in touch shortly.</p>
    <p>For urgent matters call <strong>1300 561 030</strong>.</p>
    <p>Regards,<br>Koolacube</p>
  `;

  try {
    const resend = new Resend(apiKey);
    const [internalResult, customerResult] = await Promise.allSettled([
      resend.emails.send({
        from,
        to,
        ...(to?.trim().toLowerCase() === "enquiries@hvacrgroup.com.au" ? {} : { bcc: ["enquiries@hvacrgroup.com.au"] }),
        replyTo: d.email,
        attachments: d.attachments,
        subject: `New Enquiry: ${d.mode || "Hire"} — ${d.name} ${enquiryTag(d.mode || "Hire", d.message || "")}`,
        html: internalHtml,
      }),
      resend.emails.send({
        from,
        to: d.email,
        subject: "We've received your Koolacube enquiry",
        html: customerHtml,
      }),
    ]);

    if (internalResult.status === "rejected") {
      console.error("Resend internal email exception:", internalResult.reason);
    } else if (internalResult.value.error) {
      console.error("Resend internal email error:", internalResult.value.error);
    }

    if (customerResult.status === "rejected") {
      console.error("Resend acknowledgement email exception:", customerResult.reason);
    } else if (customerResult.value.error) {
      console.error("Resend acknowledgement email error:", customerResult.value.error);
    }
    return internalResult.status === "fulfilled" && !internalResult.value.error;
  } catch (err) {
    console.error("Resend email exception:", err);
    return false;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}


// Triage only. Never suppress a submission, acknowledgement or emergency alert.
function enquiryTag(service = "", message = "") {
  const text = String(message || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  const urgent = /emergency|breakdown|not (?:cooling|working|freezing)|urgent|losing stock|temperature alarm|stopped working/.test((service + " " + text).toLowerCase());
  const marketing = /free (?:5|five) reviews|negative review you want removed|boost (?:your|their) google maps rating|gmb expert team|mark x media|reviewfount|business scope report|marketing head|ads library for australia|growganic|drafting and modeling costs|gsi mapping work|pure estimating llc|generate more qualified leads|boltly\.com\.au|rank your website|seo services|buy backlinks/.test(text);
  const route = urgent ? "Urgent" : /hire/i.test(service) ? "Hire" : /installation|quote|buy|new .*build/i.test(service) ? "Estimating" : /maintenance plan/i.test(service) ? "Maintenance" : /repair|service|callback/i.test(service) ? "Service" : "Review";
  return "[" + route + (marketing ? " · Marketing review" : "") + "] " + globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}
