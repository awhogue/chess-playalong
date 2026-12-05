// Supabase Edge Function: proxies Claude requests for signed-in, allow-listed users
// so the Anthropic API key never reaches the browser.
//
// Required secrets (set with `supabase secrets set ...`):
//   ANTHROPIC_API_KEY  - the Anthropic key to use
//   ALLOWED_EMAILS     - comma-separated list of Google account emails allowed to use it
// SUPABASE_URL and SUPABASE_ANON_KEY are provided automatically by Supabase.

import Anthropic from "npm:@anthropic-ai/sdk@1.17.0";
import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const MODEL = "claude-haiku-5-5";
const MAX_PROMPT_CHARS = 4000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Secrets are read per request so changes apply without a redeploy.
function getAllowedEmails() {
  return (Deno.env.get("ALLOWED_EMAILS") ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  // Verify the caller's Supabase session and that their email is allow-listed.
  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Not signed in" }, 401);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
  );
  const { data: { user }, error: authError } = await supabase.auth.getUser(token);
  if (authError || !user) return json({ error: "Invalid session" }, 401);

  const email = user.email?.toLowerCase();
  if (!email || !user.email_confirmed_at || !getAllowedEmails().includes(email)) {
    console.warn(`Rejected ${email ?? "(no email)"}: not in ALLOWED_EMAILS or email unconfirmed`);
    return json({ error: "This account is not authorized to use the shared API key" }, 403);
  }

  let prompt: unknown;
  try {
    ({ prompt } = await req.json());
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  if (typeof prompt !== "string" || !prompt || prompt.length > MAX_PROMPT_CHARS) {
    return json({ error: "Invalid prompt" }, 400);
  }

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) {
    console.error("ANTHROPIC_API_KEY secret is not set");
    return json({ error: "Server is missing its API key" }, 500);
  }
  const anthropic = new Anthropic({ apiKey });

  try {
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: prompt }],
    });

    if (response.stop_reason === "refusal") {
      return json({ error: "Request declined by model" }, 422);
    }

    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    return json({ text });
  } catch (e) {
    if (e instanceof Anthropic.APIError) {
      console.error("Anthropic API error", e.status, e.message);
      return json({ error: `Anthropic API error: ${e.status}` }, 502);
    }
    console.error("Unexpected error", e);
    return json({ error: "Unexpected error" }, 500);
  }
});
