import { clearAgentStatusEnv } from './agentStatusEnv'

// Strip inherited opengit agent-status hook/note/spool env vars when unit tests
// are launched from a managed CLI agent terminal so no test can write synthetic
// hook payloads into the parent terminal's live status stream.
clearAgentStatusEnv()
