/** Maps locale namespace ids to the ru dictionaries consumed by the registry and i18n audit. */
import { ru as agents } from './agents.ts'
import { ru as browserView } from './browser-view.ts'
import { ru as liangshen } from './liangshen.ts'
import { ru as market } from './market.ts'
import { ru as pet } from './pet.ts'
import { ru as pluginManager } from './plugin-manager.ts'
import { ru as presetCenter } from './preset-center.ts'
import { ru as remoteBridge } from './remote-bridge.ts'
import { ru as sessionId } from './session-id.ts'
import { ru as sessionArchive } from './session-archive.ts'
import { ru as skillExplorer } from './skill-explorer.ts'
import { ru as ssh } from './ssh.ts'
import { ru as taskBoard } from './task-board.ts'
import { ru as taskBoardGithub } from './task-board-github.ts'
import { ru as taskBoardSsh } from './task-board-ssh.ts'
import { ru as taskBoardTeam } from './task-board-team.ts'
import { ru as usage } from './usage.ts'
import { ru as webSettings } from './web-settings.ts'
import { ru as winBash } from './win-bash.ts'

export const ruDictionaries: Record<string, Record<string, string>> = {
  'dsh-agents': agents,
  'browser-view': browserView,
  'liangshen': liangshen,
  'dsh-web-ui-market': market,
  'pet': pet,
  'settings.pluginManager': pluginManager,
  'dsh-web-ui-preset-center': presetCenter,
  'remote-bridge': remoteBridge,
  'session-id': sessionId,
  'dsh-web-ui-session-archive': sessionArchive,
  'dsh-skill-explorer': skillExplorer,
  'dsh-ssh': ssh,
  'task-board': taskBoard,
  'task-board-github': taskBoardGithub,
  'task-board-ssh': taskBoardSsh,
  'task-board-team': taskBoardTeam,
  'dsh-web-ui-usage': usage,
  'web-ui-plugins': webSettings,
  'win-bash': winBash,
}
