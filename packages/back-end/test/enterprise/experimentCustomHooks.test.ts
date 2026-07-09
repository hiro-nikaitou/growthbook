import mongoose from "mongoose";
import type { Request } from "express";
import type { OrganizationInterface } from "shared/types/organization";
import type { ExperimentInterface } from "shared/types/experiment";
import { ReqContextClass } from "back-end/src/services/context";
import { runInSandbox } from "back-end/src/enterprise/sandbox/sandbox-pool";
import {
  createExperiment,
  updateExperiment,
} from "back-end/src/models/ExperimentModel";
import { setupApp } from "../api/api.setup";

// Exercises the validateExperiment custom-hook wiring end-to-end: createExperiment
// and updateExperiment run the real runValidateExperimentHooks -> _runCustomHooks
// chain against an in-memory Mongo. Only the sandbox leaf (runInSandbox, which runs
// user JS in a child process) is mocked, so each test controls the hook's verdict.

jest.mock("back-end/src/enterprise/sandbox/sandbox-pool", () => ({
  runInSandbox: jest.fn(),
}));

const mockRunInSandbox = runInSandbox as jest.MockedFunction<
  typeof runInSandbox
>;

const ORG = {
  id: "org_exp_hooks_test",
  name: "Exp Hooks Test",
  ownerEmail: "test@test.com",
  url: "",
  dateCreated: new Date(),
  members: [],
  settings: {
    environments: [{ id: "production", description: "" }],
  },
} as unknown as OrganizationInterface;

const EXISTING_ID = "exp_hooks_existing";

function makeContext(query: Record<string, string> = {}) {
  return new ReqContextClass({
    org: ORG,
    auditUser: { type: "api_key", apiKey: "key_test" },
    role: "admin",
    // context.ignoreWarnings reads req.query
    req: { query, headers: {} } as unknown as Request,
  });
}

async function seedExperimentHook() {
  await mongoose.connection.collection("customhooks").insertOne({
    id: "hook_exp_1",
    organization: ORG.id,
    dateCreated: new Date(),
    dateUpdated: new Date(),
    enabled: true,
    projects: [],
    name: "test experiment hook",
    hook: "validateExperiment",
    code: "// behavior comes from the runInSandbox mock",
  });
}

// Fields that toExperimentApiInterface reads when create/update logs an event.
const experimentBase = {
  type: "standard",
  project: "",
  projects: [],
  owner: "",
  tags: [],
  description: "",
  hypothesis: "",
  status: "draft",
  archived: false,
  hashAttribute: "id",
  hashVersion: 2,
  shareLevel: "organization",
  variations: [
    {
      id: "0",
      key: "control",
      name: "Control",
      description: "",
      screenshots: [],
    },
    {
      id: "1",
      key: "variation",
      name: "Variation 1",
      description: "",
      screenshots: [],
    },
  ],
  phases: [],
  goalMetrics: [],
  secondaryMetrics: [],
  guardrailMetrics: [],
  linkedFeatures: [],
  hasVisualChangesets: false,
  hasURLRedirects: false,
};

async function seedExperiment() {
  const doc = {
    ...experimentBase,
    id: EXISTING_ID,
    uid: "uidexphooksexisting",
    organization: ORG.id,
    trackingKey: "exp-hooks-existing",
    name: "Original Name",
    dateCreated: new Date(),
    dateUpdated: new Date(),
  };
  await mongoose.connection.collection("experiments").insertOne(doc);
  return doc as unknown as ExperimentInterface;
}

function experimentData(): Partial<ExperimentInterface> {
  return {
    ...experimentBase,
    name: "New Experiment",
    trackingKey: "new-experiment",
  } as Partial<ExperimentInterface>;
}

function countExperiments() {
  return mongoose.connection
    .collection("experiments")
    .countDocuments({ organization: ORG.id });
}

function findExperiment(id: string) {
  return mongoose.connection.collection("experiments").findOne({ id });
}

describe("experiment custom hooks", () => {
  setupApp();

  let premiumSpy: jest.SpyInstance;

  beforeEach(() => {
    premiumSpy = jest
      .spyOn(ReqContextClass.prototype, "hasPremiumFeature")
      .mockReturnValue(true);
    mockRunInSandbox.mockResolvedValue({ ok: true, warnings: [] });
  });

  afterEach(() => {
    premiumSpy.mockRestore();
  });

  it("runs the validateExperiment hook when creating an experiment", async () => {
    await seedExperimentHook();

    await createExperiment({ data: experimentData(), context: makeContext() });

    expect(mockRunInSandbox).toHaveBeenCalledTimes(1);
    // The hook receives the pending experiment as its function args
    expect(mockRunInSandbox.mock.calls[0][1]).toMatchObject({
      experiment: { name: "New Experiment" },
    });
    expect(await countExperiments()).toBe(1);
  });

  it("aborts experiment creation when a hook rejects", async () => {
    await seedExperimentHook();
    mockRunInSandbox.mockResolvedValue({
      ok: false,
      error: "Rejected by hook",
      warnings: [],
    });

    await expect(
      createExperiment({ data: experimentData(), context: makeContext() }),
    ).rejects.toThrow("Rejected by hook");

    // The rejection fires before the DB write, so nothing is persisted
    expect(mockRunInSandbox).toHaveBeenCalledTimes(1);
    expect(await countExperiments()).toBe(0);
  });

  it("runs the validateExperiment hook when updating an experiment", async () => {
    const experiment = await seedExperiment();
    await seedExperimentHook();

    const updated = await updateExperiment({
      context: makeContext(),
      experiment,
      changes: { name: "Updated Name" },
    });

    expect(mockRunInSandbox).toHaveBeenCalledTimes(1);
    expect(updated.name).toBe("Updated Name");
    expect((await findExperiment(EXISTING_ID))?.name).toBe("Updated Name");
  });

  it("aborts experiment update when a hook rejects", async () => {
    const experiment = await seedExperiment();
    await seedExperimentHook();
    mockRunInSandbox.mockResolvedValue({
      ok: false,
      error: "Update rejected",
      warnings: [],
    });

    await expect(
      updateExperiment({
        context: makeContext(),
        experiment,
        changes: { name: "Updated Name" },
      }),
    ).rejects.toThrow("Update rejected");

    expect(mockRunInSandbox).toHaveBeenCalledTimes(1);
    // The doc is untouched because the hook throws before the write
    expect((await findExperiment(EXISTING_ID))?.name).toBe("Original Name");
  });

  it("blocks on an unacknowledged soft warning and succeeds on the ignoreWarnings retry", async () => {
    const experiment = await seedExperiment();
    await seedExperimentHook();
    mockRunInSandbox.mockResolvedValue({
      ok: true,
      warnings: ["double check this"],
    });

    await expect(
      updateExperiment({
        context: makeContext(),
        experiment,
        changes: { name: "Updated Name" },
      }),
    ).rejects.toMatchObject({
      status: 422,
      warnings: ["double check this"],
    });
    expect((await findExperiment(EXISTING_ID))?.name).toBe("Original Name");

    const updated = await updateExperiment({
      context: makeContext({ ignoreWarnings: "true" }),
      experiment,
      changes: { name: "Updated Name" },
    });

    expect(updated.name).toBe("Updated Name");
    expect((await findExperiment(EXISTING_ID))?.name).toBe("Updated Name");
  });

  it("skips hooks when bypassCustomHooks is set", async () => {
    const experiment = await seedExperiment();
    await seedExperimentHook();

    const updated = await updateExperiment({
      context: makeContext(),
      experiment,
      changes: { name: "Bypassed Name" },
      bypassCustomHooks: true,
    });

    expect(mockRunInSandbox).not.toHaveBeenCalled();
    expect(updated.name).toBe("Bypassed Name");
    expect((await findExperiment(EXISTING_ID))?.name).toBe("Bypassed Name");
  });

  it("skips hooks when the org lacks the custom-hooks premium feature", async () => {
    premiumSpy.mockReturnValue(false);
    await seedExperimentHook();

    await createExperiment({ data: experimentData(), context: makeContext() });

    expect(mockRunInSandbox).not.toHaveBeenCalled();
    expect(await countExperiments()).toBe(1);
  });
});
