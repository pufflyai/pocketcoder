import { defaultBuildLogger, Template } from "e2b";

const alias = process.argv[2];
if (!alias) throw new Error("Pass a new E2B template alias.");
const template = Template()
  .fromUbuntuImage("24.04")
  .aptInstall(["docker.io"])
  .setStartCmd("sudo dockerd", "sudo docker info >/dev/null");
const build = await Template.build(template, alias, {
  cpuCount: 4,
  memoryMB: 4096,
  onBuildLogs: defaultBuildLogger(),
});
console.log(build.templateId);
