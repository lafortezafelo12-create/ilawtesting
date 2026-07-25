// netlify/functions/generate.js
// Calls the Gemini API server-side so the API key never reaches the browser.
//
// API key resolution order:
//   1. An override key saved via the admin panel (stored in Netlify Blobs)
//   2. The GEMINI_API_KEY environment variable set in Netlify
//
// Model resolution: the frontend sends a short "model key" (flash / pro /
// flash-lite) rather than a raw model ID, so if Google renames a model this
// map is the only place that needs to change.
const { connectLambda, getStore } = require("@netlify/blobs");

const MODEL_MAP = {
  flash: "gemini-3.5-flash",
  pro: "gemini-3.1-pro-preview",
  "flash-lite": "gemini-3.1-flash-lite",
};
const DEFAULT_MODEL_KEY = "flash";

// Each lesson-design pattern is expressed as an ordered list of phases.
// The model is told to structure the "flow" field using exactly these
// phases, in this order, one bold heading line per phase.
const DESIGN_PATTERNS = {
  "5Es": {
    label: "5Es",
    phases: ["Engage", "Explore", "Explain", "Elaborate", "Evaluate"],
  },
  "6Es": {
    label: "6Es",
    phases: ["Engage", "Explore", "Explain", "Elaborate", "Extend", "Evaluate"],
  },
  experiential: {
    label: "Experiential Learning (Kolb's Cycle)",
    phases: [
      "Concrete Experience",
      "Reflective Observation",
      "Abstract Conceptualization",
      "Active Experimentation",
    ],
  },
  inquiry: {
    label: "Inquiry-Based Learning",
    phases: ["Ask / Wonder", "Investigate", "Create", "Discuss", "Reflect"],
  },
  explicit: {
    label: "Explicit Instruction",
    phases: [
      "Review & State Objective",
      "Model (I Do)",
      "Guided Practice (We Do)",
      "Independent Practice (You Do)",
      "Closure & Check for Understanding",
    ],
  },
};
const DEFAULT_DESIGN_PATTERN = "5Es";

// Instructions for how to write each formative assessment type. {n} is
// replaced with the requested multiple-choice item count.
const ASSESSMENT_INSTRUCTIONS = {
  mc: (n) =>
    `**Multiple Choice Test ({n} items):** exactly ${n} questions, each as ONE bullet line in the ` +
    `format "- 1. <question stem> | A. <choice> B. <choice> C. <choice> D. <choice> | Answer: <letter>". ` +
    `Keep the whole question on a single line (do not split choices onto new lines).`,
  exitTicket:
    `**Exit Ticket:** 1-2 bullet lines with a short question or prompt learners answer on a slip of ` +
    `paper before leaving class.`,
  trueFalse:
    `**True or False:** 4-5 bullet lines, each a statement ending with "(Answer: True)" or "(Answer: False)".`,
  identification:
    `**Identification / Short Answer:** 4-5 bullet lines, each a short-answer prompt or item to identify, ` +
    `with the answer in parentheses at the end.`,
  oral:
    `**Oral Questioning:** 3-4 bullet lines of guide questions the teacher can ask learners directly.`,
  performanceTask:
    `**Performance Task (Rubric-based):** 1 bullet line describing the task, followed by 3 bullet lines ` +
    `for a simple 3-level rubric (Excellent / Satisfactory / Needs Improvement).`,
  thinkPairShare:
    `**Think-Pair-Share:** 1 bullet line with the discussion prompt, followed by 2-3 bullet lines for the ` +
    `Think / Pair / Share steps.`,
};

function buildAssessmentInstructions(assessmentTypes, mcItemCount, otherAssessment) {
  const types = Array.isArray(assessmentTypes) && assessmentTypes.length ? assessmentTypes : ["exitTicket"];
  const lines = [];
  types.forEach((t) => {
    if (t === "mc") {
      lines.push(ASSESSMENT_INSTRUCTIONS.mc(mcItemCount).replace("{n}", mcItemCount));
    } else if (t === "other") {
      const label = otherAssessment && otherAssessment.trim() ? otherAssessment.trim() : "a suitable custom assessment";
      lines.push(
        `**${label}:** design a short formative assessment activity matching this description, written as 2-3 bullet lines.`
      );
    } else if (ASSESSMENT_INSTRUCTIONS[t]) {
      lines.push(ASSESSMENT_INSTRUCTIONS[t]);
    }
  });
  return lines.join("\n");
}

async function resolveApiKey(event) {
  try {
    connectLambda(event);
    const store = getStore({ name: "ilaw-settings" });
    const override = await store.get("gemini_api_key");
    if (override && override.trim()) return override.trim();
  } catch {
    // Blobs not available (e.g. very old local setup) — fall back silently.
  }
  return process.env.GEMINI_API_KEY || null;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  const apiKey = await resolveApiKey(event);
  if (!apiKey) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error:
          "No Gemini API key is configured. Set GEMINI_API_KEY in Netlify, or add one via the Admin panel.",
      }),
    };
  }

  let payload;
  try {
    payload = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid JSON body" }) };
  }

  const {
    subject, gradeLevel, topic, numDays, model,
    designPattern, activityDetail, assessmentTypes, mcItemCount, otherAssessment,
  } = payload;

  if (!subject || !gradeLevel || !topic || !numDays) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: "subject, gradeLevel, topic, and numDays are required" }),
    };
  }

  const modelKey = MODEL_MAP[model] ? model : DEFAULT_MODEL_KEY;
  const MODEL = MODEL_MAP[modelKey];
  const days = Math.max(1, Math.min(10, parseInt(numDays, 10) || 1));
  const mcCount = Math.max(1, Math.min(20, parseInt(mcItemCount, 10) || 5));

  const pattern = DESIGN_PATTERNS[designPattern] || DESIGN_PATTERNS[DEFAULT_DESIGN_PATTERN];
  const phaseList = pattern.phases.map((p, i) => `${i + 1}. ${p}`).join("\n");
  const assessmentInstructions = buildAssessmentInstructions(assessmentTypes, mcCount, otherAssessment);
  const isDetailed = activityDetail === "detailed";

  const flowFormatBlock = isDetailed
    ? `
FLOW FORMAT — structure every day's "flow" using the "${pattern.label}" lesson design pattern, with
each phase written out as a fully detailed, numbered activity so another teacher could run it from
this text alone. Use exactly these phases, in this order:
${phaseList}

For EACH phase, write it in this exact structure:
"**{Phase Name}:**" (bold heading line for the phase, e.g. "**Engage:**")
"**Activity No. {n}: {short, specific activity title}**" (bold heading line — number activities 1, 2, 3...
  sequentially across the day, one per phase, in phase order)
"**Directions:**" (bold heading line) followed by 1-2 bullet lines ("- ...") giving the exact setup and
  instructions the teacher gives learners before they begin (what to say, what to hand out, how to
  group learners).
"**Process:**" (bold heading line) followed by 3-6 bullet lines ("- ..."), each one numbered step of
  what happens during the activity, written as "- Step 1: ...", "- Step 2: ...", etc., specific enough
  that another teacher could execute it without guessing.

After the Process steps for the final phase, add one more bullet line noting a specific inclusive
accommodation for that day's activities.`
    : `
FLOW FORMAT — structure every day's "flow" using the "${pattern.label}" lesson design pattern.
Use exactly these phases, in this order, one bold heading line per phase (e.g. "**Engage:**") followed
by 2-4 bullet lines ("- ...") describing concrete, grade-appropriate classroom actions for that phase.
Phases:
${phaseList}`;

  const schemaHint = `
Return ONLY valid JSON (no markdown fences, no commentary) matching exactly this shape:
{
  "competency": "single string: a specific, well-articulated learning competency for the whole lesson, plus its Content Standard and Performance Standard, aligned to MATATAG for this grade level and topic",
  "days": [
    {
      "day": 1,
      "objectives": "string: ONE measurable objective for this day, written with a specific action verb (e.g. identify, describe, compare, classify), derived directly from the overall competency above so every day visibly builds toward it",
      "learnerContext": "string: a short note anticipating how learners' readiness may vary for this specific day's task, and what that implies for how the day's activities should be adjusted",
      "preLesson": "string: how to get learners ready for this day's lesson, as 1-2 bullet lines starting with \\"- \\"",
      "flow": "string: the day's activity flow, formatted as described below in FLOW FORMAT",
      "resources": "string: learning resources needed for this day, as bullet lines starting with \\"- \\"",
      "integration": "string: a genuine, specific cross-subject connection for this day (name the subject and exactly how it connects) — only write 'N/A' if there truly is none, which should be rare",
      "assessment": "string: formative assessment content for this day, formatted as described below in ASSESSMENT FORMAT",
      "extended": "string: formatted as described below in EXTENDED LEARNING FORMAT"
    }
  ]
}
The "days" array must contain exactly ${days} objects, with "day" numbered 1 to ${days} in order, forming a coherent, logically sequenced ${days}-day lesson (not ${days} repeats of the same thing). Every day's objectives, flow, and assessment must clearly trace back to the same overall competency — a reader should be able to see the throughline across all sections, not disconnected activities.

FORMATTING RULES (applies to preLesson, flow, resources, assessment, extended):
- Use "\\n" to separate lines within a field's string value.
- Bulleted lines start with "- ".
- Use **double asterisks** to bold short labels/headings (e.g. "**Engage:**"), never bold whole sentences.
- Do not use any other markdown (no #, no numbered-list syntax outside what's specified below).
- Write every bullet concretely and specifically enough that another teacher could run the lesson from
  this text alone, with no further explanation needed — name the actual question to ask, the actual
  material to hold up, the actual instruction to give. Avoid vague filler like "discuss the topic" or
  "do an activity."

${flowFormatBlock}

Across these phases (not just in one phase), you must visibly weave in ALL of the following Learning
Design Principles — spread them naturally across different phases rather than bolting them all onto
the last phase:
- make the day's objective clear and understandable to learners in their own words
- guide learners with a modeled or shared example before letting them try the task independently
- include at least one moment where the teacher checks learners' understanding AND well-being, not
  only at the very end
- explicitly connect today's new concept to a competency or skill learners already have from a
  previous lesson
- include genuine peer collaboration (pairs or small groups), not just individual seatwork
- include a short reflection prompt that helps learners see why the lesson matters to them personally
- include inclusive accommodations that go beyond one generic line — vary them across days/phases to
  address different needs (e.g. visual/hearing support, learners needing more processing time,
  multilingual learners, learners from under-resourced households)

ASSESSMENT FORMAT — the "assessment" field for every day must include ALL of the following, each as a
bold heading line followed by its bullet content, using the exact instructions given:
${assessmentInstructions}
After that, add one final bold line "**Evidence of Success:**" followed by one bullet line stating the
specific, observable sign that a learner has met today's objective (not just "learners understood" —
describe what a successful answer or action actually looks like), so the assessment clearly generates
evidence of whether learning happened.

EXTENDED LEARNING FORMAT — the "extended" field must contain exactly two parts, each a bold heading
followed by one concrete, actionable bullet line:
- "**If learners need more support:**" — a specific, actionable adjustment or re-teaching approach for
  learners who struggled with today's objective.
- "**If learners are ready to extend:**" — a specific, actionable task that stretches learners who
  mastered today's objective quickly.
`.trim();

  const prompt = `You are an expert Philippine DepEd basic education teacher writing a Daily Lesson Log (DLL) in the ILAW Format for the MATATAG curriculum. Your output will be evaluated against the official ILAW quality rubric, so it must satisfy all of the following:
1. Intentions (competency/objectives) are clearly and specifically stated.
2. Intentions are coherent and evident across every section — objectives, flow, and assessment all visibly trace back to the same competency.
3. The learning experience is clear enough that another teacher could implement it without extra explanation.
4. The learning experience is well-designed, with the Learning Design Principles intentionally embedded throughout (not token gestures).
5. The learning experience maximizes genuine opportunities for cross-subject integration.
6. The learning experience is inclusive, with varied, concrete support for learners with disabilities, barriers, or unique contexts.
7. Assessment is integrated throughout the session, not just tacked on at the end, to reveal learners' progress and support needs.
8. Assessment strategies generate real evidence of whether learning was successful.
9. The "Ways Forward" section offers actionable interventions to extend or adjust learning, differentiated for learners who need support versus learners ready to go further.

Subject/Learning Area: ${subject}
Grade Level: ${gradeLevel}
Topic/Competency focus: ${topic}
Number of days/sessions: ${days}
Lesson design pattern to follow: ${pattern.label}

CONTEXT AND LEVEL REQUIREMENTS (very important):
- Write in clear, grade-appropriate English matched to the cognitive level and typical vocabulary of a
  Filipino learner in ${gradeLevel}. Use simpler sentences and concrete, hands-on examples for lower
  grades; more academic vocabulary and abstract reasoning are acceptable for higher grades.
- Ground every example, scenario, and material in the Philippine setting: use Filipino learner names
  (e.g. Ana, Mateo, Liza, Jomar, Kristine), local settings (barangay, palengke, sari-sari store,
  jeepney, rice field, school canteen), Philippine peso (₱) for any money examples, and locally familiar
  plants/animals/food (e.g. mango, santol, carabao, adobo, sinigang) instead of foreign references.
  Avoid US-centric defaults (no dollars, no Fahrenheit, no foreign brand names or settings).
- Keep every activity realistic for a public school classroom with limited materials (recycled/low-cost
  materials, items learners can bring from home, or simple teacher demonstrations).

${schemaHint}`;

  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.6,
          },
        }),
      }
    );

    if (!resp.ok) {
      const errText = await resp.text();
      return {
        statusCode: 502,
        body: JSON.stringify({ error: "Gemini API error", details: errText, model: MODEL }),
      };
    }

    const data = await resp.json();
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        statusCode: 502,
        body: JSON.stringify({ error: "Model did not return valid JSON", raw: text }),
      };
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(parsed),
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: String(err) }) };
  }
};
