/** Runs the `migrate` CLI from its SOURCE in a process of its own; `bin/migrate.js` would prefer a build in `dist/` */
import { runCli } from '../../../src/core/modules/migrate/cli/migrate-cli';

process.chdir(process.env.FIXTURE_CWD as string);
void runCli();
