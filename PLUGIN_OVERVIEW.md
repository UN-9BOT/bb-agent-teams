## What you can do

Organize agents into teams, give them roles, and define tasks with dependencies. Follow progress, attempts, decisions, and artifacts from the Agent Teams panel in a BB thread. The plugin also supports independent review and provides commands for agents and the CLI.

## How it works

Start a team from a thread with a connected BB environment. The background service selects ready tasks and dispatches them through BB. Team state is stored in BB's database and restored after a reload. When delivery is uncertain, the plugin holds the task for investigation instead of automatically dispatching it again.

## Requirements and limitations

Requires BB with Plugin SDK 0.6.255 or later, suitable environments and models, and the permissions needed by each agent. Model providers may charge for usage. The plugin is an early release: some recovery, authorization, migration, and real-environment scenarios have not been fully verified. A read intent does not itself enforce filesystem permissions; those are configured in BB.
