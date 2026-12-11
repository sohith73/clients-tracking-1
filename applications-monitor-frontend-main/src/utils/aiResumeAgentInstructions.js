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
        '1. Setup (nothing to configure). Load the ops key from the dashboard backend checkout on this machine. Never print, log or paste it:',
        '   OPS_KEY=$(awk -F= \'/^OPS_SECRET_KEY=/{sub(/^OPS_SECRET_KEY=/,""); print}\' ~/"Codding/DEPLOY/deploy v1/DASH/flashfire-dashboard-backend-main/.env")',
        `   API=${apiUrl || 'https://dashboard-api.flashfirejobs.com'}`,
        '   If OPS_KEY comes out empty, stop and say so.',
        '',
        '2. Claim the next job:',
        '   curl -sS -X POST "$API/ai-resume/agent/claim" \\',
        '     -H "x-ops-key: $OPS_KEY" \\',
        '     -H "content-type: application/json" \\',
        `     -d '${claimBody}'`,
        '   A 204 response means there is nothing to do: stop.',
        '   A 409 no_base_resume means this job was skipped (client has no base resume): claim again.',
        '   A 502 means the resume service is down and the job went back to the queue: stop and try later.',
        '   Otherwise you hold the job for 15 minutes. The response has everything you need:',
        '   lease.jobId, job.jobDescription, baseResume.resumeData, profile (context only), clientPrompt and rules.',
        '',
        '3. Optimize baseResume.resumeData for job.jobDescription.',
        '   Follow `rules` first, then clientPrompt.',
        '   Keep the exact JSON shape and every id. Never return fewer bullets for a role than the base resume has.',
        '   Change only the summary, the bullets and the skills. The server restores anything else you change.',
        '   Never copy personal details from profile into the resume.',
        '',
        '4. Submit the result:',
        '   curl -sS -X POST "$API/ai-resume/agent/jobs/<jobId>/result" \\',
        '     -H "x-ops-key: $OPS_KEY" \\',
        '     -H "content-type: application/json" \\',
        '     -d \'{"resumeData": { ... }}\'',
        '   On a 422, read the error, fix the JSON and resend once.',
        '   On a 409 lease_not_held your 15 minutes ran out: go back to step 2.',
        '   On any other failure, report it instead:',
        '   curl -sS -X POST "$API/ai-resume/agent/jobs/<jobId>/fail" \\',
        '     -H "x-ops-key: $OPS_KEY" \\',
        '     -H "content-type: application/json" \\',
        '     -d \'{"error": "<what went wrong>"}\'',
        '',
        '5. Go back to step 2 and repeat until the claim returns 204.',
    ].join('\n');
}
