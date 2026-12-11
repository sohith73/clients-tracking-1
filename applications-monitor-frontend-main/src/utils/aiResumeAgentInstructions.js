// Step-by-step instructions an operator pastes into a Claude Code or Codex
// session so that CLI works one client's AI resume queue. Pure: no env reads,
// no DOM, so the AI Resume page and any test can call it the same way.

export const AI_RESUME_AGENT_ENGINES = ['claude', 'codex'];

const ENGINE_LABEL = { claude: 'Claude', codex: 'Codex' };

/**
 * @param {{ email: string, engine: 'claude' | 'codex', dashboardApiUrl: string }} o
 * @returns {string} plain-text instructions, empty when the engine runs server-side
 */
export function buildAgentInstructions({ email, engine, dashboardApiUrl }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanEngine = String(engine || '').trim().toLowerCase();
    if (!cleanEmail || !AI_RESUME_AGENT_ENGINES.includes(cleanEngine)) return '';
    const apiUrl = String(dashboardApiUrl || '').trim().replace(/\/+$/, '');
    const label = ENGINE_LABEL[cleanEngine];
    const claimBody = JSON.stringify({ engine: cleanEngine, email: cleanEmail, agentName: `${cleanEngine}-cli` });

    return [
        `You are the ${label} AI resume optimizer for the Flashfire client ${cleanEmail}.`,
        'Work through this client\'s queue one job at a time. Follow these steps in order.',
        '',
        '1. Environment. You need these variables set before you start:',
        '   FLASHFIRE_READONLY_MONGODB_URI  connection string for a READ-ONLY MongoDB user',
        '   AI_RESUME_AGENT_KEY             agent key, sent as the x-agent-key header',
        `   DASHBOARD_API_URL               dashboard backend base URL (${apiUrl || 'ask the ops team'})`,
        '   If any of them is missing, stop and say which one.',
        '',
        '2. Claim the next job:',
        '   curl -sS -X POST "$DASHBOARD_API_URL/ai-resume/agent/claim" \\',
        '     -H "x-agent-key: $AI_RESUME_AGENT_KEY" \\',
        '     -H "content-type: application/json" \\',
        `     -d '${claimBody}'`,
        '   A 204 response means there is nothing to do: stop.',
        '   A 409 no_base_resume means this job was skipped (client has no base resume): claim again.',
        '   A 502 means the resume service is down and the job went back to the queue: stop and try later.',
        '   Otherwise the response is a lease. Keep lease.jobId, the base resume (baseResume.resumeData) and the `rules` it returns.',
        '',
        '3. Read the inputs with FLASHFIRE_READONLY_MONGODB_URI (read only):',
        '   - jobdbs: the document whose _id is lease.jobId; use its jobDescription.',
        `   - profiles: the document whose email is "${cleanEmail}".`,
        `   - airesumeconfigs: the document whose email is "${cleanEmail}"; use its prompt.`,
        '   Never write to the database. Never read, copy or output ssn or any key, token or password field.',
        '',
        '4. Optimize baseResume.resumeData for this job.',
        '   Follow the returned `rules` first, then the client prompt.',
        '   Keep the exact JSON shape and every id. Never return fewer bullets for a role than the base resume has.',
        '   Change only the summary, the bullets and the skills. The server restores anything else you change.',
        '',
        '5. Submit the result:',
        '   curl -sS -X POST "$DASHBOARD_API_URL/ai-resume/agent/jobs/<jobId>/result" \\',
        '     -H "x-agent-key: $AI_RESUME_AGENT_KEY" \\',
        '     -H "content-type: application/json" \\',
        '     -d \'{"resumeData": { ... }}\'',
        '   On a 422, read the error, fix the JSON and resend once.',
        '   On a 409 lease_not_held your 15 minutes ran out: go back to step 2.',
        '   On any other failure, report it instead:',
        '   curl -sS -X POST "$DASHBOARD_API_URL/ai-resume/agent/jobs/<jobId>/fail" \\',
        '     -H "x-agent-key: $AI_RESUME_AGENT_KEY" \\',
        '     -H "content-type: application/json" \\',
        '     -d \'{"error": "<what went wrong>"}\'',
        '',
        '6. Go back to step 2 and repeat until the claim returns 204.',
    ].join('\n');
}
