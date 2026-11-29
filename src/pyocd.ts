import { DebugProtocol } from '@vscode/debugprotocol';
import {
    ConfigurationArguments, GDBServerController, RTTServerHelper, SWOConfigureEvent,
    createPortName, genDownloadCommands, getGDBSWOInitCommands, parseHexOrDecInt
} from './common';
import { EventEmitter } from 'events';

export class PyOCDServerController extends EventEmitter implements GDBServerController {
    public readonly name: string = 'PyOCD';
    public readonly portsNeeded: string[] = ['gdbPort', 'consolePort', 'swoPort'];

    private args: ConfigurationArguments;
    private ports: { [name: string]: number };
    private rttHelper: RTTServerHelper = new RTTServerHelper();

    constructor() {
        super();
    }

    public setPorts(ports: { [name: string]: number }): void {
        this.ports = ports;
    }

    public setArguments(args: ConfigurationArguments): void {
        this.args = args;
    }

    public customRequest(command: string, response: DebugProtocol.Response, args: any): boolean {
        return false;
    }

    public initCommands(): string[] {
        const gdbport = this.ports[createPortName(this.args.targetProcessor)];

        return [
            `target-select extended-remote localhost:${gdbport}`,
            // Following needed for SWO and accessing some peripherals.
            // Generally not a good thing to do
            'interpreter-exec console "set mem inaccessible-by-default off"'
        ];
    }

    public launchCommands(): string[] {
        const commands = [
            ...genDownloadCommands(this.args, ['interpreter-exec console "monitor reset halt"']),
            'interpreter-exec console "monitor reset halt"'
        ];
        return commands;
    }

    public attachCommands(): string[] {
        const commands = [
            'interpreter-exec console "monitor halt"'
        ];
        return commands;
    }

    public resetCommands(): string[] {
        const commands: string[] = [
            'interpreter-exec console "monitor reset"'
        ];
        return commands;
    }

    private rttCommands(): string[] {
        const commands: string[] = [];
        const rttConfig = this.args.rttConfig;

        if (this.args.request === 'launch' && rttConfig.clearSearch) {
            // The RTT control block may contain a valid search string from a previous run
            // and RTT ends up outputting garbage. Or, the server could read garbage and
            // misconfigure itself. Following will clear the RTT header which
            // will cause the server to wait for the server to actually be initialized
            commands.push(`interpreter-exec console "monitor fill 8 ${rttConfig.address} ${rttConfig.searchId.length} 0"`);
        }

        return commands;
    }

    public swoAndRTTCommands(): string[] {
        const commands: string[] = [];

        if (this.args.swoConfig.enabled) {
            const swocommands = this.SWOConfigurationCommands();
            commands.push(...swocommands);
        }

        if (this.args.rttConfig.enabled && !this.args.pvtIsReset) {
            const rttCommands = this.rttCommands();
            commands.push(...rttCommands);
        }

        return commands;
    }

    private SWOConfigurationCommands(): string[] {
        const commands = getGDBSWOInitCommands(this.args.swoConfig);
        return commands.map((c) => `interpreter-exec console "${c}"`);
    }

    public serverExecutable(): string {
        const exeName = 'pyocd';
        const ret = this.args.serverpath ? this.args.serverpath : exeName;
        return ret;
    }

    public allocateRTTPorts(): Promise<void> {
        return this.rttHelper.allocateRTTPorts(this.args.rttConfig);
    }

    public requiresSymbolsBeforeLaunch(): boolean {
        const rttConfig = this.args.rttConfig;
        return rttConfig.enabled && (!rttConfig.address || rttConfig.address === 'auto');
    }

    private buildRTTChannelConfig(channel: number, port: number): Record<string, unknown> {
        return {
            number: channel,
            mode: 'server',
            port: port,
        };
    }

    private buildRTTConfig(): string {
        const channels: Record<string, unknown>[] = [];

        for (const [channelString, portString] of Object.entries(this.rttHelper.rttLocalPortMap)) {
            const channel = parseInt(channelString, 10);
            const port = parseInt(portString, 10);

            channels.push(this.buildRTTChannelConfig(channel, port));
        }

        if (channels.length === 0) {
            return null;
        }

        const config = {
            'pname': this.args.rttConfig.processorName,
            'control-block': {
                address: parseHexOrDecInt(this.args.rttConfig.address),
                size: this.args.rttConfig.searchSize
            },
            'channel': channels
        };

        return JSON.stringify([config]);
    }

    public serverArguments(): string[] {
        const gdbport = this.ports['gdbPort'];
        const telnetport = this.ports['consolePort'];

        let serverargs = [
            'gdbserver',
            '--port', gdbport.toString(),
            '--telnet-port', telnetport.toString()
        ];

        if (this.args.boardId) {
            serverargs.push('--board');
            serverargs.push(this.args.boardId);
        }

        if (this.args.targetId) {
            serverargs.push('--target');
            serverargs.push(this.args.targetId.toString());
        }

        if (this.args.cmsisPack) {
            serverargs.push('--pack');
            serverargs.push(this.args.cmsisPack.toString());
        }

        if (this.args.rttConfig.enabled) {
            const config = this.buildRTTConfig();
            if (config) {
                serverargs.push('-O', `rtt=${config}`);
            }
        }

        if (this.args.swoConfig.enabled) {
            const source = this.args.swoConfig.source;
            if ((source === 'probe') || (source === 'socket') || (source === 'file')) {
                const swoPort = this.ports[createPortName(this.args.targetProcessor, 'swoPort')];
                const cpuF = this.args.swoConfig.cpuFrequency;
                const swoF = this.args.swoConfig.swoFrequency || '1';
                const args = [
                    '-O', 'enable_swv=1',
                    '-O', 'swv_raw_enable=true',
                    '-O', `swv_raw_port=${swoPort}`,
                    '-O', `swv_system_clock=${cpuF}`,
                    '-O', `swv_clock=${swoF}`];
                serverargs.push(...args);
            }
        }

        if (this.args.serverArgs) {
            serverargs = serverargs.concat(this.args.serverArgs);
        }

        return serverargs;
    }

    public initMatch(): RegExp {
        return /GDB server (listening|started) (at|on) port/;
    }

    public serverLaunchStarted(): void {}
    public serverLaunchCompleted(): void {
        if (this.args.swoConfig.enabled) {
            const source = this.args.swoConfig.source;
            if ((source === 'probe') || (source === 'socket') || (source === 'file')) {
                const swoPortNm = createPortName(this.args.targetProcessor, 'swoPort');
                this.emit('event', new SWOConfigureEvent({
                    type: 'socket',
                    args: this.args,
                    port: this.ports[swoPortNm].toString(10)
                }));
            } else if (source === 'serial') {
                this.emit('event', new SWOConfigureEvent({
                    type: 'serial',
                    args: this.args,
                    device: this.args.swoConfig.source,
                    baudRate: this.args.swoConfig.swoFrequency
                }));
            }
        }
    }

    public debuggerLaunchStarted(): void {}
    public debuggerLaunchCompleted(): void {
        this.rttHelper.emitConfigures(this.args.rttConfig, this);
    }
}
