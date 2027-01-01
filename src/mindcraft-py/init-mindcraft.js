import * as Mindcraft from '../mindcraft/mindcraft.js';
import settings from '../../settings.js';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { resolveMindserverPort } from '../utils/mindserver_endpoint.js';

function parseArguments() {
    return yargs(hideBin(process.argv))
        .option('mindserver_port', {
            type: 'number',
            describe: 'Mindserver port',
            default: resolveMindserverPort()
        })
        .help()
        .alias('help', 'h')
        .parse();
}

const args = parseArguments();

settings.mindserver_port = resolveMindserverPort({}, args.mindserver_port);

Mindcraft.init(false, settings.mindserver_port, false);

console.log(`Mindcraft initialized with MindServer at localhost:${settings.mindserver_port}`);
