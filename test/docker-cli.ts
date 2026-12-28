// A process boundary for the local tests. The real daemon check runs in CI.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { chmod } from 'node:fs/promises';

export async function installDockerCli(command: string, images: string[]) {
  await Bun.write(command, `#!/bin/sh\nexec "${process.execPath}" "${import.meta.path}" "$0" "$@"\n`);
  await chmod(command, 0o700);
  await Bun.write(`${command}.images`, images.join('\n'));
}

if (import.meta.main) {
  const [, , command, operation, ...args] = process.argv;
  const file = `${command}.json`;
  const flag = (name: string) => args[args.indexOf(name) + 1]!;
  appendFileSync(`${command}.log`, `${operation} ${args.join(' ')}\n`);
  const fail = (message: string) => {
    console.error(message);
    process.exit(1);
  };

  switch (operation) {
    case 'create': {
      if (existsSync(file)) fail('Duplicate container');
      const [address, port, target] = flag('-p').split(':');
      const labels: Record<string, string> = {};
      for (const [index, arg] of args.entries()) {
        if (arg !== '--label') continue;
        const [key, value] = args[index + 1]!.split('=');
        labels[key!] = value!;
      }
      const failure = `${command}.create-failure`;
      if (existsSync(failure) && readFileSync(failure, 'utf8') === 'conflict') {
        labels['io.smartware.connectors.creation'] = 'other-process';
      }
      const container = {
        Id: 'test-id',
        Name: flag('--name'),
        Config: { Image: args.at(-1), Labels: labels },
        State: { Running: true },
        HostConfig: { RestartPolicy: { Name: flag('--restart') } },
        NetworkSettings: { Ports: { [`${target}/tcp`]: [{ HostIp: address, HostPort: port }] } },
      };
      writeFileSync(file, JSON.stringify(container));
      if (existsSync(failure)) fail('Create failed');
      console.log(container.Id);
      break;
    }
    case 'start':
      if (args[0] !== 'test-id' || !existsSync(file)) fail('Unknown container');
      if (existsSync(`${command}.bind-failure`)) fail('Port is occupied');
      break;
    case 'container':
      if (!existsSync(file)) fail('Error: No such container');
      console.log(readFileSync(file, 'utf8'));
      break;
    case 'rm':
      if (args.at(-1) !== 'test-id' || existsSync(`${command}.fail`)) fail('Cannot remove');
      rmSync(file);
      break;
    case 'images':
      console.log(readFileSync(`${command}.images`, 'utf8'));
      break;
    case 'ps':
      if (existsSync(file)) {
        const info: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (info && typeof info === 'object' && 'Name' in info) console.log(info.Name);
      }
      break;
    default:
      fail('Unexpected Docker command');
  }
}
