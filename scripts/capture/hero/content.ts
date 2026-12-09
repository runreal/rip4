// Synthetic content for the README hero recording: a game-studio style tree
// (engine modules, gameplay code, plugins, config, pipeline tools) whose files
// are generated from their path and a revision number, so any revision can be
// rewritten and every edit produces a plausible diff.

export type User = "mira" | "jonas" | "kai" | "sana" | "theo";
export const USERS: readonly User[] = ["mira", "jonas", "kai", "sana", "theo"];
export const FULL_NAMES: Record<User, string> = {
  mira: "Mira Castellanos",
  jonas: "Jonas Weber",
  kai: "Kai Nakamura",
  sana: "Sana Okafor",
  theo: "Theo Lindqvist",
};

interface Module {
  readonly path: string;
  readonly name: string;
  readonly owner: User;
  readonly nouns: readonly string[];
  readonly params: readonly string[];
  readonly stems: readonly string[];
}

const MODULES: readonly Module[] = [
  {
    path: "Source/Runtime/Renderer",
    name: "Renderer",
    owner: "mira",
    nouns: ["CascadeSplits", "DepthBias", "ShadowAtlas", "LightMask", "TileBins", "Exposure"],
    params: ["FRDGBuilder& GraphBuilder", "const FViewInfo& View", "int32 CascadeIndex"],
    stems: [
      "ShadowCascades",
      "VirtualShadowMaps",
      "DeferredLighting",
      "PostProcessBloom",
      "TemporalUpscaler",
      "SceneVisibility",
      "LightGrid",
      "ScreenSpaceReflections",
      "VolumetricFog",
      "HairShading",
      "TranslucencyPass",
      "MeshDrawCommands",
    ],
  },
  {
    path: "Source/Runtime/RHI",
    name: "RHI",
    owner: "mira",
    nouns: ["Fences", "Descriptors", "Barriers", "Residency", "Readbacks", "Heaps"],
    params: ["FRHICommandList& CmdList", "uint32 FrameIndex", "const FRHIResourceDesc& Desc"],
    stems: [
      "MetalCommandBuffer",
      "MetalAsyncCompute",
      "VulkanPipelineCache",
      "VulkanDescriptorPool",
      "D3D12Residency",
      "D3D12Barriers",
      "ResourcePool",
      "GPUReadback",
    ],
  },
  {
    path: "Source/Runtime/Net",
    name: "Net",
    owner: "kai",
    nouns: ["Channels", "Dormancy", "Bunches", "Saturation", "Checkpoints", "Priorities"],
    params: ["UNetConnection* Connection", "float DeltaSeconds", "FOutBunch& Bunch"],
    stems: [
      "ReplicationGraph",
      "NetDriver",
      "PacketHandler",
      "NetSerialization",
      "ReplayRecorder",
      "RPCValidation",
    ],
  },
  {
    path: "Source/Runtime/Core",
    name: "Core",
    owner: "kai",
    nouns: ["Workers", "Arenas", "Allocations", "Tasks", "Strings"],
    params: ["int32 WorkerIndex", "SIZE_T Size", "const TCHAR* Name"],
    stems: ["TaskGraph", "MemoryArena", "StringTable", "FrameProfiler"],
  },
  {
    path: "Source/Runtime/Animation",
    name: "Animation",
    owner: "theo",
    nouns: ["Poses", "FootLocks", "BlendWeights", "RootMotion", "Chains"],
    params: ["FPoseContext& Output", "float DeltaSeconds", "const FCompactPose& Pose"],
    stems: ["MotionMatching", "FootPlacement", "Retargeter", "BlendSpaceEval", "AnimGraphRuntime"],
  },
  {
    path: "Source/Runtime/Audio",
    name: "Audio",
    owner: "theo",
    nouns: ["Voices", "Submixes", "OcclusionRays", "ReverbSends", "Stingers"],
    params: ["FAudioDevice& Device", "float DeltaSeconds", "const FListener& Listener"],
    stems: ["AudioMixer", "ReverbZones", "OcclusionTracer", "MusicStateMachine"],
  },
  {
    path: "Source/Ember/Gameplay",
    name: "EmberGameplay",
    owner: "jonas",
    nouns: ["Interactables", "Slots", "Objectives", "DropWeights", "Cells"],
    params: ["AEmberCharacter* Instigator", "float DeltaSeconds", "const FHitResult& Hit"],
    stems: [
      "InteractionComponent",
      "InventoryComponent",
      "QuestTracker",
      "LootTable",
      "SaveGameSubsystem",
      "WorldStreamer",
    ],
  },
  {
    path: "Source/Ember/Abilities",
    name: "EmberAbilities",
    owner: "jonas",
    nouns: ["Cooldowns", "Attributes", "Modifiers", "Charges", "Targets"],
    params: ["const FAbilityContext& Context", "float DeltaSeconds", "AActor* Target"],
    stems: [
      "AbilitySystem",
      "DashAbility",
      "GrappleAbility",
      "CooldownManager",
      "AttributeSet",
      "DamageExecution",
    ],
  },
  {
    path: "Source/Ember/Characters",
    name: "EmberCharacters",
    owner: "jonas",
    nouns: ["Ledges", "Velocity", "CameraOffsets", "Stances"],
    params: ["float DeltaSeconds", "const FVector& Input", "EMovementMode Mode"],
    stems: ["EmberCharacter", "CharacterMovement", "ClimbingComponent", "CameraRig"],
  },
  {
    path: "Source/Ember/AI",
    name: "EmberAI",
    owner: "theo",
    nouns: ["Stimuli", "Agents", "PathPoints", "Squads", "Orders"],
    params: ["AAIController* Controller", "float DeltaSeconds", "const FNavLocation& Goal"],
    stems: [
      "BehaviorTreeTasks",
      "PerceptionSystem",
      "NavmeshQuery",
      "CrowdAvoidance",
      "SquadCoordinator",
    ],
  },
  {
    path: "Source/Ember/UI",
    name: "EmberUI",
    owner: "sana",
    nouns: ["Widgets", "Glyphs", "Markers", "Labels", "Layouts"],
    params: ["const FGeometry& Geometry", "float DeltaSeconds", "UWidget* Parent"],
    stems: [
      "HUDWidget",
      "InventoryScreen",
      "MinimapWidget",
      "SettingsMenu",
      "DamageNumbers",
      "ControllerPrompts",
    ],
  },
  {
    path: "Plugins/EmberOnline/Source/EmberOnline",
    name: "EmberOnline",
    owner: "kai",
    nouns: ["Sessions", "Tickets", "Invites", "Entitlements", "Regions"],
    params: ["const FUniqueNetId& UserId", "float TimeoutSeconds", "FOnlineResult& Result"],
    stems: ["SessionBrowser", "Matchmaking", "PartyService", "EntitlementCache", "VoiceChannel"],
  },
  {
    path: "Plugins/PhotonVFX/Source/PhotonVFX",
    name: "PhotonVFX",
    owner: "sana",
    nouns: ["Emitters", "Particles", "Ribbons", "SortKeys"],
    params: ["FRDGBuilder& GraphBuilder", "float DeltaSeconds", "const FSceneView& View"],
    stems: ["ParticleEmitter", "GPUSpriteSim", "RibbonRenderer", "EffectPool"],
  },
];

const CONFIGS: readonly { path: string; owner: User }[] = [
  { path: "Config/DefaultEngine.ini", owner: "mira" },
  { path: "Config/DefaultScalability.ini", owner: "mira" },
  { path: "Config/DefaultGame.ini", owner: "jonas" },
  { path: "Config/DefaultInput.ini", owner: "jonas" },
  { path: "Config/DefaultDeviceProfiles.ini", owner: "kai" },
  { path: "Config/DefaultEditor.ini", owner: "sana" },
];
const TOOLS = [
  "cook_shards",
  "asset_audit",
  "build_graph",
  "ddc_warmup",
  "localization_sync",
  "perf_capture",
  "shader_stats",
  "crash_triage",
];

export interface FileDef {
  readonly path: string;
  readonly owner: User;
  readonly kind: "cpp" | "h" | "cs" | "ini" | "py";
  readonly module?: Module;
  readonly stem?: string;
}

export function files(): FileDef[] {
  const out: FileDef[] = [];
  for (const module of MODULES) {
    for (const stem of module.stems) {
      out.push({
        path: `${module.path}/Private/${stem}.cpp`,
        owner: module.owner,
        kind: "cpp",
        module,
        stem,
      });
      out.push({
        path: `${module.path}/Public/${stem}.h`,
        owner: module.owner,
        kind: "h",
        module,
        stem,
      });
    }
    out.push({
      path: `${module.path}/${module.name}.Build.cs`,
      owner: module.owner,
      kind: "cs",
      module,
    });
  }
  for (const config of CONFIGS) out.push({ ...config, kind: "ini" });
  for (const tool of TOOLS)
    out.push({ path: `Tools/Pipeline/${tool}.py`, owner: "sana", kind: "py" });
  return out;
}

/** xorshift seeded from a string: the same path always generates the same file. */
function rng(seed: string) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    return (h >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)]!;
const float = (r: () => number, max = 4) => (r() * max + 0.05).toFixed(3);
const int = (r: () => number, max = 512) => String(8 + Math.floor(r() * max));

const VERBS = [
  "Update",
  "Build",
  "Resolve",
  "Gather",
  "Compute",
  "Flush",
  "Prepare",
  "Apply",
  "Validate",
  "Tick",
];
const COMMENTS = [
  "Stabilize against sub-pixel camera jitter",
  "Metal reports zero-sized dispatches here; skip them",
  "Clamp so split-screen views do not starve the budget",
  "Avoid a hitch when large cells stream in",
  "Keep in sync with the shader constant",
  "Match the console defaults",
  "Cheaper than re-sorting every frame",
  "Guard against a stale handle after level travel",
  "Spread the work across two frames",
  "Low-spec devices cannot afford the full pass",
];

interface Fn {
  readonly name: string;
  readonly params: string;
  readonly body: readonly string[];
}

function functions(file: FileDef, rev: number): Fn[] {
  const module = file.module!;
  const key = `${module.path}/${file.stem}`;
  const r = rng(`${key}#fns`);
  const count = 6 + Math.floor(r() * 4);
  const fns: Fn[] = [];
  const used = new Set<string>();
  for (let i = 0; i < count; i++) {
    let name = "";
    let noun = "";
    do {
      noun = pick(r, module.nouns);
      name = pick(r, VERBS) + noun;
    } while (used.has(name));
    used.add(name);
    const arr = noun;
    const member = `${noun}Weight`;
    const body: string[] = [
      `SCOPED_NAMED_EVENT(${name}, FColor::Red);`,
      `const float ${noun}Scale = ${float(r)}f;`,
    ];
    const templates: (() => string[])[] = [
      () => [`if (${arr}.IsEmpty())`, `{`, `    return;`, `}`],
      () => [
        `for (int32 Index = 0; Index < ${arr}.Num(); ++Index)`,
        `{`,
        `    ${arr}[Index].Weight *= ${noun}Scale;`,
        `}`,
      ],
      () => [`check(${arr}.Num() <= MaxBatchSize);`],
      () => [`UE_LOG(LogEmber, Verbose, TEXT("${noun}: %d"), ${arr}.Num());`],
      () => [`${member} = FMath::Clamp(${member} + ${float(r, 1)}f, 0.0f, ${float(r, 8)}f);`],
      () => [`const int32 Budget = ${int(r)} - ${arr}.Num();`],
      () => [`bDirty |= ${member} > ${float(r, 2)}f;`],
    ];
    const statements = 3 + Math.floor(r() * 4);
    for (let s = 0; s < statements; s++) body.push(...pick(r, templates)());
    // Revisions edit the body cumulatively, so a later revision keeps earlier edits.
    for (let k = 1; k <= rev; k++) {
      const e = rng(`${key}#${i}@${k}`);
      if (i !== k % count && e() > 0.3) continue;
      const kind = (k + i) % 3;
      if (kind === 0) {
        const at = body.findIndex((line, index) => index > 0 && /\d+\.\d+f/.test(line));
        if (at > 0) body[at] = body[at]!.replace(/\d+\.\d+f/, `${float(e)}f`);
        else body.splice(2, 0, `${member} *= ${float(e, 1)}f;`);
      } else if (kind === 1) {
        body.splice(
          2,
          0,
          `// ${pick(e, COMMENTS)}`,
          `${member} = FMath::Min(${member}, ${float(e, 6)}f);`,
        );
      } else {
        body.push(`bDirty |= ${arr}.Num() > ${int(e, 64)};`);
      }
    }
    fns.push({ name, params: pick(r, module.params), body });
  }
  return fns;
}

function cpp(file: FileDef, rev: number): string {
  const r = rng(`${file.path}#head`);
  const lines = [
    "// Copyright Ember Studio. All Rights Reserved.",
    "",
    `#include "${file.stem}.h"`,
    `#include "${file.module!.name}Private.h"`,
    `#include "Math/UnrealMathUtility.h"`,
    "",
    `DEFINE_LOG_CATEGORY_STATIC(LogEmber, Log, All);`,
    "",
    `static constexpr int32 MaxBatchSize = ${int(r, 2048)};`,
    "",
  ];
  for (const fn of functions(file, rev)) {
    lines.push(`void F${file.stem}::${fn.name}(${fn.params})`, "{");
    for (const line of fn.body) lines.push(line ? `    ${line}` : "");
    lines.push("}", "");
  }
  return lines.join("\n");
}

function header(file: FileDef, rev: number): string {
  const fns = functions(file, rev);
  const api = `${file.module!.name.toUpperCase()}_API`;
  const nouns = [...new Set(fns.map((fn) => fn.name.replace(/^[A-Z][a-z]+/, "")))];
  const r = rng(`${file.path}#members@${rev >> 1}`);
  return [
    "// Copyright Ember Studio. All Rights Reserved.",
    "",
    "#pragma once",
    "",
    `#include "CoreMinimal.h"`,
    "",
    `class ${api} F${file.stem}`,
    "{",
    "public:",
    ...fns.map((fn) => `    void ${fn.name}(${fn.params});`),
    "",
    "private:",
    ...nouns.flatMap((noun) => [
      `    TArray<F${noun.replace(/s$/, "")}Entry> ${noun};`,
      `    float ${noun}Weight = ${float(r, 2)}f;`,
    ]),
    "    bool bDirty = false;",
    "};",
    "",
  ].join("\n");
}

function buildCs(file: FileDef, rev: number): string {
  const deps = ["Core", "CoreUObject", "Engine", "RenderCore", "RHI", "NetCore", "UMG", "Slate"];
  const r = rng(`${file.path}#deps`);
  const chosen = deps.filter(() => r() > 0.4);
  if (rev > 2) chosen.push("TraceLog");
  const name = file.module!.name;
  return [
    "// Copyright Ember Studio. All Rights Reserved.",
    "",
    "using UnrealBuildTool;",
    "",
    `public class ${name} : ModuleRules`,
    "{",
    `    public ${name}(ReadOnlyTargetRules Target) : base(Target)`,
    "    {",
    "        PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;",
    `        PublicDependencyModuleNames.AddRange(new string[] { ${chosen.map((d) => `"${d}"`).join(", ")} });`,
    "    }",
    "}",
    "",
  ].join("\n");
}

const CVARS: Record<string, readonly string[]> = {
  "/Script/Engine.RendererSettings": [
    "r.Shadow.Virtual.Enable",
    "r.Shadow.CSM.MaxCascades",
    "r.Shadow.DistanceScale",
    "r.TSR.History.ScreenPercentage",
    "r.VolumetricFog.GridPixelSize",
    "r.SSR.Quality",
    "r.Bloom.Quality",
  ],
  "/Script/Engine.Engine": ["bSmoothFrameRate", "MinDesiredFrameRate", "NearClipPlane"],
  "/Script/EmberGame.EmberGameSettings": [
    "GrappleMaxRange",
    "DashCooldown",
    "LootRarityBias",
    "AutosaveIntervalSeconds",
  ],
  "/Script/Engine.InputSettings": ["MouseSensitivity", "AxisDeadZone", "bEnableGestureRecognizer"],
  "Ember_Console DeviceProfile": [
    "r.ScreenPercentage",
    "r.Streaming.PoolSize",
    "fx.MaxCPUParticlesPerEmitter",
  ],
  "/Script/UnrealEd.EditorPerformanceSettings": [
    "bThrottleCPUWhenNotForeground",
    "bShowFrameRateAndMemory",
  ],
};

const INI_SECTIONS: Record<string, readonly string[]> = {
  DefaultEngine: ["/Script/Engine.RendererSettings", "/Script/Engine.Engine"],
  DefaultScalability: ["/Script/Engine.RendererSettings"],
  DefaultGame: ["/Script/EmberGame.EmberGameSettings"],
  DefaultInput: ["/Script/Engine.InputSettings"],
  DefaultDeviceProfiles: ["Ember_Console DeviceProfile"],
  DefaultEditor: ["/Script/UnrealEd.EditorPerformanceSettings"],
};

function ini(file: FileDef, rev: number): string {
  const sections =
    INI_SECTIONS[
      file.path
        .split("/")
        .pop()!
        .replace(/\.ini$/, "")
    ]!;
  const lines: string[] = [];
  for (const [s, section] of sections.entries()) {
    lines.push(`[${section}]`);
    for (const [k, key] of CVARS[section]!.entries()) {
      const v = rng(
        `${file.path}#${section}#${key}@${rev > 0 && (rev + s + k) % 3 === 0 ? rev : 0}`,
      );
      lines.push(
        `${key}=${key.startsWith("b") ? (v() > 0.5 ? "True" : "False") : (v() * 4).toFixed(2)}`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

function py(file: FileDef, rev: number): string {
  const r = rng(`${file.path}#py`);
  const tool = file.path.split("/").pop()!.replace(/\.py$/, "");
  const lines = [
    `"""${tool.replace(/_/g, " ")}: part of the Ember build pipeline."""`,
    "",
    "import argparse",
    "import json",
    "import pathlib",
    "",
    `DEFAULT_SHARDS = ${int(r, 32)}`,
    "",
  ];
  const steps = ["collect", "filter", "score", "partition", "report"];
  for (const [i, step] of steps.entries()) {
    const threshold = rng(`${file.path}#${step}@${(rev + i) % 4 === 0 ? rev : 0}`);
    lines.push(
      `def ${step}(items, limit=${int(threshold, 200)}):`,
      `    """${step.charAt(0).toUpperCase() + step.slice(1)} pipeline items."""`,
      `    selected = [item for item in items if item.get("size", 0) < limit]`,
      `    return sorted(selected, key=lambda item: item["path"])`,
      "",
      "",
    );
  }
  lines.push(
    "def main():",
    "    parser = argparse.ArgumentParser()",
    '    parser.add_argument("manifest", type=pathlib.Path)',
    "    args = parser.parse_args()",
    "    items = json.loads(args.manifest.read_text())",
    "    print(json.dumps(report(partition(score(filter(collect(items)))))))",
    "",
    "",
    'if __name__ == "__main__":',
    "    main()",
    "",
  );
  return lines.join("\n");
}

export function content(file: FileDef, rev: number): string {
  switch (file.kind) {
    case "cpp":
      return cpp(file, rev);
    case "h":
      return header(file, rev);
    case "cs":
      return buildCs(file, rev);
    case "ini":
      return ini(file, rev);
    case "py":
      return py(file, rev);
  }
}

/** A new file added by a pending change. */
export function addedFile(path: string, stem: string, moduleName: string): string {
  const module = MODULES.find((m) => m.name === moduleName)!;
  return cpp({ path, owner: module.owner, kind: "cpp", module, stem }, 0);
}

const SUBJECTS: Record<User, readonly string[]> = {
  mira: [
    "Fix shadow cascade flicker",
    "VSM: keep cached pages across camera cuts",
    "Bloom: halve bandwidth on mobile GPUs",
    "TSR: reduce ghosting on thin foliage",
    "Volumetric fog: fix banding at low exposure",
    "RHI: pool Vulkan descriptor sets per frame",
    "D3D12: batch resource barriers in the base pass",
    "Fence async compute before the lighting pass",
    "Light grid: cull lights per tile before upload",
    "SSR: clamp roughness fade for wet surfaces",
    "Hair shading: fix NaN in dual scattering",
  ],
  jonas: [
    "Grapple: keep momentum when the hook breaks",
    "Inventory: stack consumables on pickup",
    "Quest tracker: fix stale objective after load",
    "Dash: respect cooldown reduction from gear",
    "Loot tables: weight rare drops by player level",
    "Save game: write slots off the game thread",
    "Climbing: stop snapping to ledges behind the camera",
    "Damage: apply armour before shields",
    "Interaction: prefer doors over pickups",
    "World streamer: preload cells along player velocity",
  ],
  kai: [
    "Replication graph: skip dormant actors",
    "NetDriver: cap saturation on 30 Hz servers",
    "Replay: compress checkpoint deltas",
    "RPC validation: reject out-of-range ability ids",
    "Matchmaking: retry with backoff on region timeout",
    "Party service: keep invites across travel",
    "Session browser: paginate results",
    "Task graph: do not wake every worker for tiny tasks",
    "Memory arena: align large allocations to 64 KB",
  ],
  sana: [
    "HUD: fix ammo counter overlap at 21:9",
    "Minimap: cache the icon atlas between levels",
    "Settings: apply resolution without a restart",
    "Damage numbers: pool widgets",
    "Controller prompts: follow the last input device",
    "VFX: pool ribbon emitters",
    "GPU sprites: depth-sort translucent emitters only",
    "cook_shards: balance shards by asset size",
    "asset_audit: flag textures over 4K",
    "ddc_warmup: skip unchanged maps",
  ],
  theo: [
    "Motion matching: prune poses below cost threshold",
    "Foot placement: fix sliding on stairs",
    "Retargeter: keep root motion scale",
    "Audio mixer: duck music under dialogue",
    "Occlusion: trace fewer rays for distant emitters",
    "Reverb zones: blend over 0.3 s",
    "Perception: forget stimuli after 8 s",
    "Crowd avoidance: separate by capsule radius",
    "Squad AI: stagger flanking orders",
    "Behavior tree: abort move when the target is lost",
  ],
};
const PREFIXES = ["", "", "", "WIP: ", "[review] ", "Shelved for QA: "];
const SUFFIXES = [
  "",
  "",
  " on Metal",
  " on Vulkan",
  " on D3D12",
  " in split-screen",
  " for the vertical slice",
  " in the harbour map",
  " for cinematics",
  " on low-spec",
  " (follow-up)",
  ", part 2",
];

export function description(user: User, index: number): string {
  const subjects = SUBJECTS[user];
  const r = rng(`${user}#${index}`);
  return pick(r, PREFIXES) + subjects[index % subjects.length]! + pick(r, SUFFIXES);
}
