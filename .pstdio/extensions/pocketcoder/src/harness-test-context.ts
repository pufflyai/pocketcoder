export const controllerTargetFiles = {
  async readText(): Promise<string> {
    throw new Error("Machine turns should read through the controller");
  },
};
