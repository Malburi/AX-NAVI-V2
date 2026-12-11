import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyAiPatch, buildIndex } from "../build-index.mjs";
import { assessTargetCoverage } from "../adapters/registry.mjs";
import { COMMANDS } from "../query-index.mjs";
import { validateHarness } from "../validate-harness.mjs";

// agents/lib/tests/build-index.test.mjs -> dirname 4회(tests->lib->agents->루트)
const PLUGIN_ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));

function write(root, rel, content) {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function writeBytes(root, rel, buffer) {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, buffer);
}

/* EUC-KR로 인코딩된 struts-config.xml 픽스처. 한글 주석과 속성 순서가 뒤섞인 action 3개 + 주석 처리된 action 1개. */
const EUCKR_STRUTS_HEX = "3c3f786d6c2076657273696f6e3d22312e302220656e636f64696e673d226575632d6b72223f3e0a3c7374727574732d636f6e6669673e0a20203c616374696f6e2d6d617070696e67733e0a202020203c212d2d20bcf6bfe4c1b6bbe720b8f1b7cf20c1b6c8b8202d2d3e0a202020203c616374696f6e20706174683d222f6261636b2f64656d616e642f6c6973742220747970653d22636f6d2e61636d652e44656d616e644c697374416374696f6e22206e616d653d2264656d616e64466f726d222073636f70653d2272657175657374222f3e0a202020203c212d2d20bcd3bcba20bcf8bcadb0a120b9ddb4ebc0ce20bdc7c1a620b7b9b0c5bdc320c7fcc5c2202d2d3e0a202020203c616374696f6e206e616d653d2264656d616e64466f726d2220747970653d22636f6d2e61636d652e44656d616e6453617665416374696f6e2220706174683d222f6261636b2f64656d616e642f73617665222076616c69646174653d2274727565222f3e0a202020203c212d2d207479706520bef8c0cc20666f7277617264b8b820c0d6b4c220c8adb8e920c0fcbfeb20b8c5c7ce202d2d3e0a202020203c616374696f6e20706174683d222f6261636b2f64656d616e642f68656c702220666f72776172643d222f6a73702f64656d616e642f68656c702e6a7370222f3e0a202020203c212d2d0a202020203c616374696f6e20706174683d222f6261636b2f64656d616e642f6c65676163792220747970653d22636f6d2e61636d652e44656164416374696f6e222f3e0a202020202d2d3e0a20203c2f616374696f6e2d6d617070696e67733e0a3c2f7374727574732d636f6e6669673e0a";

function json(root, name) {
  return JSON.parse(readFileSync(join(root, "_workspace", "index", name), "utf8"));
}

export async function test(register, assert) {
  register("deterministic indexer가 심볼·호출·API·SQL 인덱스를 생성한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "_workspace/indexer-config.json", JSON.stringify({
        init_layout: "monorepo",
        workspace_mode: true,
        workspaces: [
          { id: "backend", path: "backend", kind: "backend", stack: "Spring Boot" },
          { id: "frontend", path: "frontend", kind: "frontend", stack: "TypeScript", calls_backend_api: true },
        ],
      }));
      write(root, "backend/OrderController.java", `package com.acme;
@RequestMapping("/orders")
public class OrderController {
  @Autowired private OrderService service;
  @PostMapping("/{id}/cancel")
  public void cancel() { service.cancel(); }
}
class OrderService {
  @Transactional
  public void cancel() { repository.remove(); }
}
class Repository { public void remove() {} }
`);
      write(root, "backend/OrderMapper.xml", `<mapper namespace="OrderMapper">
  <update id="cancel">UPDATE ORDERS SET STATUS='CANCEL' WHERE ID=#{id}</update>
</mapper>`);
      write(root, "frontend/api.ts", `export async function cancelOrder(id: string) {
  return fetch(\`/orders/\${id}/cancel\`, { method: "POST" });
}`);

      const first = buildIndex({ root, mode: "init", tier: "Standard", config: null });
      assert.ok(first.indexes.includes("symbols"), "symbols index");
      assert.ok(first.indexes.includes("api_contract"), "api contracts index");
      assert.ok(first.indexes.includes("sql_usage"), "sql usage index");
      assert.ok(json(root, "symbols.json").symbols.some((item) => item.id === "com.acme.OrderController"), "OrderController symbol");
      const callGraph = json(root, "call_graph.json");
      assert.ok(callGraph.edges.some((item) => item.type === "call" && item.to.endsWith("OrderService.cancel")), `service.cancel call edge: ${JSON.stringify(callGraph)}`);
      assert.equal(json(root, "api_contract.json").matches.length, 1);
      assert.equal(json(root, "sql_usage.json").sqls[0].id, "OrderMapper.cancel");
      assert.equal(json(root, "_meta.json").init_layout, "monorepo");

      /*
       * 파일별 facts 캐시는 두지 않는다(2026-08-14 폐지 유지, 2026-08-16 재실측으로 확인).
       * facts가 원본 소스보다 훨씬 커서 캐시 직렬화·파싱이 재추출보다 비쌌다 — build-index.mjs의
       * "파일 분석 워커 병렬화" 주석 참조. 계약으로 고정해 둔다: 재실행은 항상 전량 재분석한다.
       */
      const second = buildIndex({ root, mode: "incremental", tier: "Standard", config: null });
      assert.equal(second.analyzed, second.files);
      assert.equal(second.reused, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("테스트·배포 인벤토리를 파일명·매니페스트에서 집계해 _analysis_input에 싣는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-inventory-"));
    try {
      write(root, "pom.xml", "<project><dependencies><dependency><artifactId>junit-jupiter</artifactId></dependency><dependency><artifactId>mockito-core</artifactId></dependency></dependencies><build><plugins><plugin><artifactId>jacoco-maven-plugin</artifactId></plugin></plugins></build></project>");
      write(root, "src/main/java/com/acme/App.java", "package com.acme; public class App { public void run() {} }");
      write(root, "src/test/java/com/acme/AppTest.java", "package com.acme; public class AppTest { void t() {} }");
      write(root, "Dockerfile", "FROM eclipse-temurin:17");
      write(root, ".github/workflows/ci.yml", "on: push");
      write(root, "deploy/k8s/deployment.yaml", "kind: Deployment");
      write(root, "src/main/webapp/WEB-INF/web.xml", "<web-app/>");
      write(root, "build.sh", "mvn package");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const inv = json(root, "_analysis_input.json").evidence.test_deploy_inventory;
      assert.equal(JSON.stringify(inv.test_frameworks.map((f) => f.name)), JSON.stringify(["JUnit", "Mockito"]));
      assert.equal(inv.test_frameworks[0].evidence_file, "pom.xml");
      assert.equal(inv.coverage_tools[0].name, "JaCoCo");
      assert.equal(inv.test_file_count, 1);
      assert.equal(inv.test_dirs.items[0], "src/test");
      assert.equal(inv.deploy.containers.items[0], "Dockerfile");
      assert.equal(inv.deploy.ci.items[0], ".github/workflows/ci.yml");
      assert.equal(inv.deploy.iac.items[0], "deploy/k8s/deployment.yaml");
      assert.equal(inv.deploy.app_servers.items[0], "src/main/webapp/WEB-INF/web.xml");
      assert.equal(inv.deploy.build_scripts.items[0], "build.sh");
      assert.equal(inv.deploy_file_count, 5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("Standard도 AI 없이 기본 기계 인덱스를 생성한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-standard-"));
    try {
      write(root, "src/simple.ts", "export function hello() { return 'hello'; }\n");
      const result = buildIndex({ root, mode: "init", tier: "Standard", config: null });
      assert.ok(result.indexes.includes("symbols"));
      assert.ok(result.indexes.includes("call_graph"));
      assert.equal(json(root, "_meta.json").tier, "Standard");
      assert.equal(json(root, "_meta.json").init_layout, "single-root");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("Init Scope Gate의 include_paths 밖 소스는 읽지 않는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-scope-"));
    try {
      write(root, "_workspace/indexer-config.json", JSON.stringify({
        init_layout: "selected-paths",
        include_paths: ["selected"],
        workspace_mode: false,
        workspaces: [{ id: "root", path: "", kind: "backend", stack: "unknown" }],
      }));
      write(root, "selected/Included.ts", "export function included() { return 1; }\n");
      write(root, "outside/Excluded.ts", "export function excluded() { return 2; }\n");
      const result = buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const symbols = json(root, "symbols.json").symbols;
      assert.equal(result.files, 1);
      assert.equal(json(root, "_meta.json").init_layout, "selected-paths");
      assert.ok(symbols.some((item) => item.file === "selected/Included.ts"));
      assert.ok(!symbols.some((item) => item.file === "outside/Excluded.ts"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("raw SQL은 완결된 SQL 문장만 추출하고 UI·HTTP·번역 문자열을 제외한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-raw-sql-"));
    try {
      write(root, "src/WebConfig.java", `registry.allowedMethods("GET", "POST", "DELETE");\n`);
      write(root, "src/ui.js", `
const css = "select-router-transition";
const action = "delete-node";
const query = "SELECT ID, STATUS FROM ORDERS WHERE ID = ?";
const mutation = 'UPDATE ORDERS SET STATUS = ? WHERE ID = ?';
`);
      write(root, "src/mock.json", JSON.stringify({ select: "select-one", delete: "Delete", update: "update:" }));
      write(root, "src/data.sql", "INSERT INTO LABELS VALUES ('Delete', 'Select');\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const sqls = json(root, "sql_usage.json").sqls;
      assert.equal(sqls.map((item) => item.type).sort().join(","), "select,update");
      assert.ok(sqls.some((item) => item.tables.includes("ORDERS")));
      assert.ok(sqls.every((item) => ["select", "insert", "update", "delete", "ddl"].includes(item.type)));
      assert.ok(!sqls.some((item) => /WebConfig|mock\.json|data\.sql/.test(item.file)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("AI 보강은 전체 JSON 재작성 없이 작은 edge patch만 병합한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-patch-"));
    try {
      write(root, "src/simple.ts", "export function first() { return 1; }\nexport function second() { return 2; }\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [{ op: "add_edge", edge: { from: "src.simple.first", to: "src.simple.second", type: "call", confidence: "MEDIUM", evidence: "dynamic dispatch resolved from cited snippet" } }],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 1);
      assert.ok(json(root, "call_graph.json").edges.some((item) => item.origin === "ai-enrichment"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("AI 보강 patch는 analyzer 문서형(flat)과 중첩형을 모두 적용한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-patch-flat-"));
    try {
      write(root, "src/simple.ts", "export function first() { return 1; }\nexport function second() { return 2; }\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      // agents/analyzer.md가 지시하는 평면 형태. 이전 구현은 이걸 전부 조용히 거부했다.
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [{
          op: "add_edge", from: "src.simple.first", to: "src.simple.second", type: "call",
          file: "src/simple.ts", line: 1, confidence: "HIGH", reason: "호출 인자 타입이 단일 후보를 가리킴",
        }],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 1, `flat patch 적용: ${JSON.stringify(result)}`);
      assert.equal(result.rejected, 0);
      const edge = json(root, "call_graph.json").edges.find((item) => item.origin === "ai-enrichment");
      assert.ok(edge, "ai-enrichment edge");
      assert.equal(edge.evidence, "호출 인자 타입이 단일 후보를 가리킴", "flat form의 reason이 근거로 보존된다");
      assert.equal(json(root, "_meta.json").ai_enrichment.applied, 1);
      // digest는 그래프에서 파생되므로 보강 후 값이 갱신돼야 한다.
      const digest = json(root, "_analysis_input.json").digest;
      assert.ok(digest.hubs.some((item) => item.id === "src.simple.second"), `보강된 허브 반영: ${JSON.stringify(digest.hubs)}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("AI 보강 patch가 전부 거부되면 조용히 성공하지 않고 사유를 남긴다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-patch-reject-"));
    try {
      write(root, "src/simple.ts", "export function first() { return 1; }\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [
          { op: "add_edge", from: "does.not.Exist", to: "src.simple.first", type: "call" },
          { op: "add_node", id: "src.simple.invented" },
          { op: "add_edge", from: "src.simple.first", to: "src.simple.first", type: "teleport" },
        ],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 0);
      assert.equal(result.rejected, 3, JSON.stringify(result));
      assert.equal(result.rejected_reasons.unknown_from_node, 1);
      assert.equal(result.rejected_reasons.unsupported_op, 1);
      assert.equal(result.rejected_reasons.invalid_edge_type, 1);
      assert.ok(result.rejected_samples.length >= 3, "거부 표본 기록");
      assert.equal(json(root, "_meta.json").ai_enrichment.rejected, 3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("AI 보강으로 API 엔드포인트·외부 통신에 설명을 추가할 수 있다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-desc-"));
    try {
      write(root, "src/OrderController.java", `package com.acme;
@RequestMapping("/orders")
public class OrderController {
  @PostMapping("/{id}/cancel")
  public void cancel() { }
}
class PaymentGatewayClient {
  RestTemplate restTemplate;
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const endpointId = json(root, "api_contract.json").endpoints[0].id;
      const commId = json(root, "external_io.json").communications[0].id;
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [
          { op: "set_endpoint_description", id: endpointId, description: "주문을 취소 처리한다" },
          { op: "set_communication_description", id: commId, description: "결제 게이트웨이에 취소 요청을 전달한다" },
        ],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 2, JSON.stringify(result));
      assert.equal(result.rejected, 0);
      assert.equal(json(root, "api_contract.json").endpoints[0].description, "주문을 취소 처리한다");
      assert.equal(json(root, "external_io.json").communications[0].description, "결제 게이트웨이에 취소 요청을 전달한다");
      assert.equal(json(root, "_meta.json").ai_enrichment.applied, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("설명 보강 오퍼레이션이 존재하지 않는 id를 가리키면 unknown_id로 거부된다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-desc-reject-"));
    try {
      write(root, "src/OrderController.java", `package com.acme;
@RequestMapping("/orders")
public class OrderController {
  @PostMapping("/{id}/cancel")
  public void cancel() { }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [{ op: "set_endpoint_description", id: "does.not.exist", description: "존재하지 않는 엔드포인트" }],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 0);
      assert.equal(result.rejected, 1);
      assert.equal(result.rejected_reasons.unknown_id, 1, JSON.stringify(result));
      assert.equal(json(root, "api_contract.json").endpoints[0].description, undefined, "거부된 항목은 description이 안 생김");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("add_edge와 설명 보강이 섞인 패치도 서로 오염 없이 각자 적용된다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-desc-mixed-"));
    try {
      write(root, "src/simple.ts", "export function first() { return 1; }\nexport function second() { return 2; }\n");
      write(root, "src/OrderController.java", `package com.acme;
@RequestMapping("/orders")
public class OrderController {
  @PostMapping("/{id}/cancel")
  public void cancel() { }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const endpointId = json(root, "api_contract.json").endpoints[0].id;
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [
          { op: "add_edge", from: "src.simple.first", to: "src.simple.second", type: "call", confidence: "MEDIUM", evidence: "동적 디스패치" },
          { op: "set_endpoint_description", id: endpointId, description: "주문을 취소 처리한다" },
          { op: "add_node", id: "src.simple.invented" },
        ],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 2, JSON.stringify(result));
      assert.equal(result.rejected, 1);
      assert.equal(result.rejected_reasons.unsupported_op, 1, "add_node는 여전히 unsupported_op로 집계된다");
      assert.ok(json(root, "call_graph.json").edges.some((item) => item.origin === "ai-enrichment"), "call_graph edge 보강은 그대로 동작");
      assert.equal(json(root, "api_contract.json").endpoints[0].description, "주문을 취소 처리한다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("set_node_note/set_edge_note로 콜 그래프 노드·엣지에 설명을 추가할 수 있다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-note-"));
    try {
      write(root, "src/simple.ts", "export function first() { return 1; }\nexport function second() { return 2; }\n");
      write(root, "src/OrderController.java", `package com.acme;
@RequestMapping("/orders")
public class OrderController {
  @Autowired private OrderService service;
  @PostMapping("/{id}/cancel")
  public void cancel() { service.cancel(); }
}
class OrderService {
  public void cancel() { }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const graph = json(root, "call_graph.json");
      const serviceNode = graph.nodes.find((n) => n.id.endsWith("OrderService.cancel"));
      const callEdge = graph.edges.find((e) => e.type === "call" && e.to.endsWith("OrderService.cancel"));
      assert.ok(serviceNode, `OrderService.cancel 노드: ${JSON.stringify(graph.nodes)}`);
      assert.ok(callEdge, `호출 엣지: ${JSON.stringify(graph.edges)}`);
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [
          { op: "set_node_note", id: serviceNode.id, note: "주문 취소 업무 로직을 처리한다" },
          { op: "set_edge_note", from: callEdge.from, to: callEdge.to, type: callEdge.type, note: "취소 요청을 서비스 계층으로 위임한다" },
        ],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 2, JSON.stringify(result));
      assert.equal(result.rejected, 0);
      const updated = json(root, "call_graph.json");
      assert.equal(updated.nodes.find((n) => n.id === serviceNode.id).note, "주문 취소 업무 로직을 처리한다");
      const updatedEdge = updated.edges.find((e) => e.from === callEdge.from && e.to === callEdge.to && e.type === callEdge.type);
      assert.equal(updatedEdge.note, "취소 요청을 서비스 계층으로 위임한다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("set_node_note/set_edge_note가 존재하지 않는 대상을 가리키면 거부된다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-note-reject-"));
    try {
      write(root, "src/simple.ts", "export function first() { return 1; }\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [
          { op: "set_node_note", id: "does.not.exist", note: "존재하지 않음" },
          { op: "set_edge_note", from: "does.not.exist", to: "src.simple.first", type: "call", note: "존재하지 않는 엣지" },
        ],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 0);
      assert.equal(result.rejected, 2, JSON.stringify(result));
      assert.equal(result.rejected_reasons.unknown_id, 1);
      assert.equal(result.rejected_reasons.unknown_edge, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("add_edge로 새로 추가한 엣지에 같은 패치의 set_edge_note로 바로 설명을 붙일 수 있다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-note-combo-"));
    try {
      write(root, "src/simple.ts", "export function first() { return 1; }\nexport function second() { return 2; }\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [
          { op: "add_edge", from: "src.simple.first", to: "src.simple.second", type: "call", confidence: "MEDIUM", evidence: "동적 디스패치" },
          { op: "set_edge_note", from: "src.simple.first", to: "src.simple.second", type: "call", note: "두 번째 값 계산을 위임한다" },
          { op: "set_node_note", id: "src.simple.first", note: "첫 번째 값을 계산한다" },
        ],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 3, JSON.stringify(result));
      assert.equal(result.rejected, 0);
      const graph = json(root, "call_graph.json");
      const edge = graph.edges.find((e) => e.from === "src.simple.first" && e.to === "src.simple.second" && e.type === "call");
      assert.ok(edge, "add_edge로 추가된 엣지");
      assert.equal(edge.note, "두 번째 값 계산을 위임한다", "같은 패치 내에서 방금 추가한 엣지에도 note 적용됨");
      assert.equal(graph.nodes.find((n) => n.id === "src.simple.first").note, "첫 번째 값을 계산한다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("분석 입력 팩이 허브·모듈·위험 digest를 상한과 함께 제공한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-digest-"));
    try {
      write(root, "src/main/java/com/acme/OrderController.java", `package com.acme;
@RequestMapping("/orders")
public class OrderController {
  @Autowired private OrderService service;
  @PostMapping("/{id}/cancel")
  public void cancel() { service.cancel(); }
}
class OrderService {
  @Transactional
  public void cancel() { repository.remove(); }
  public void neverCalled() {}
}
class Repository { public void remove() {} }
`);
      write(root, "src/main/resources/mapper/OrderMapper.xml", `<mapper namespace="com.acme.OrderMapper">
  <update id="cancel">UPDATE TBL_ORDER SET STATUS='CANCEL' WHERE ID=#{id}</update>
</mapper>`);
      write(root, "legacy/list.jsp", "<%@ page contentType=\"text/html\" %><script src=\"/js/list.js\"></script>");

      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const input = json(root, "_analysis_input.json");
      const digest = input.digest;
      assert.ok(digest, "digest 블록 존재");
      // 허브: 호출을 받는 심볼이 in-degree 순으로 노출된다.
      assert.ok(digest.hubs.some((item) => item.id.endsWith("OrderService.cancel")), `허브 목록: ${JSON.stringify(digest.hubs)}`);
      assert.ok(digest.hubs.every((item) => typeof item.in_degree === "number" && typeof item.out_degree === "number"));
      assert.ok(digest.entry_points.length > 0, "진입점 목록");
      assert.ok(digest.modules.some((item) => item.path.startsWith("src/main")), `모듈 목록: ${JSON.stringify(digest.modules)}`);
      assert.ok(digest.transactions.some((item) => item.marker), "트랜잭션 경계 요약");
      assert.ok(digest.sql_top_tables.some((item) => item.name === "tbl_order"), `SQL 상위 테이블: ${JSON.stringify(digest.sql_top_tables)}`);
      assert.ok(digest.endpoints.some((item) => item.method === "POST"), `엔드포인트 요약: ${JSON.stringify(digest.endpoints)}`);
      // PARTIAL 확장자를 노출해야 analyzer가 전체 재순회 없이 커버리지 구멍을 메울 수 있다.
      assert.ok(digest.partial_coverage_extensions.some((item) => item.extension === ".jsp"), `PARTIAL 노출: ${JSON.stringify(digest.partial_coverage_extensions)}`);
      // 상한과 잘린 개수를 항상 함께 기록한다.
      assert.ok(Number.isInteger(digest.hubs_truncated) && Number.isInteger(digest.modules_truncated));
      assert.ok(Number.isInteger(input.evidence.representative_files_truncated));
      assert.equal(input.analyzer_contract.digest_guided_selective_read, true);
      // Standard에서도 데드 코드 후보와 API 인덱스를 갖는다 (이전에는 Full/pair 전용이었다).
      assert.ok(digest.dead_code_candidates.some((item) => item.id.endsWith("OrderService.neverCalled")), `데드 코드 후보: ${JSON.stringify(digest.dead_code_candidates)}`);
      assert.ok(json(root, "_meta.json").indexes.includes("api_contract"), "단일 저장소도 api_contract 생성");
      assert.equal(json(root, "api_contract.json").matches.length, 0, "consumer가 없으면 매칭은 빈 배열");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("ESM/CJS 확장자(.mjs/.cjs/.mts/.cts)도 FULL로 인덱싱한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-esm-"));
    try {
      write(root, "src/service.mjs", "export function loadOrder() { return 1; }\nexport function cancelOrder() { return loadOrder(); }\n");
      write(root, "src/legacy.cjs", "function helper() { return 2; }\nmodule.exports = { helper };\n");
      write(root, "src/typed.mts", "export function typedHandler(): number { return 3; }\n");
      // TypeScript 반환 타입 주석이 있으면 예전 정규식이 함수를 통째로 놓쳤다.
      write(root, "src/typed.ts", `export async function fetchOrders(id: string): Promise<Order[]> { return []; }
export const buildLabel = (value: number): string => { return String(value); };
class OrderStore {
  save(order: Order): void { }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const symbols = json(root, "symbols.json").symbols.map((item) => item.id);
      const graphNodes = json(root, "call_graph.json").nodes.map((item) => item.id);
      assert.ok(symbols.some((id) => id.endsWith("fetchOrders")), `async Promise 반환 타입 함수: ${JSON.stringify(symbols)}`);
      assert.ok(symbols.some((id) => id.endsWith("buildLabel")), `타입 주석 화살표 함수: ${JSON.stringify(symbols)}`);
      assert.ok(graphNodes.some((id) => id.endsWith("OrderStore.save")), `타입 주석 클래스 메서드: ${JSON.stringify(graphNodes)}`);
      // 확장자 목록이 네 곳에 중복돼 .mjs가 누락되면 ESM 프로젝트 심볼이 0건이 된다.
      assert.ok(symbols.some((id) => id.endsWith("loadOrder")), `.mjs 심볼: ${JSON.stringify(symbols)}`);
      assert.ok(symbols.some((id) => id.endsWith("helper")), `.cjs 심볼: ${JSON.stringify(symbols)}`);
      assert.ok(symbols.some((id) => id.endsWith("typedHandler")), `.mts 심볼: ${JSON.stringify(symbols)}`);
      assert.ok(json(root, "call_graph.json").edges.some((edge) => edge.to.endsWith("loadOrder")), "ESM 내부 호출 엣지");
      const coverage = json(root, "_meta.json").adapter_coverage;
      for (const ext of [".mjs", ".cjs", ".mts"]) {
        const entry = coverage.extensions.find((item) => item.extension === ext);
        assert.equal(entry?.level, "FULL", `${ext}는 FULL 커버리지여야 함: ${JSON.stringify(coverage.extensions)}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("대표 파일 목록 상한이 Tier에 비례한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-repfiles-"));
    try {
      for (let i = 0; i < 200; i += 1) {
        write(root, `src/mod${i}.ts`, `export function handler${i}() { return ${i}; }\n`);
      }
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const standard = json(root, "_analysis_input.json").evidence;
      assert.ok(standard.representative_files.length <= 150, `Standard 상한 150: ${standard.representative_files.length}`);
      buildIndex({ root, mode: "init", tier: "Full", config: null });
      const full = json(root, "_analysis_input.json").evidence;
      assert.ok(full.representative_files.length > standard.representative_files.length, `Full이 더 많은 대표 파일을 준다: ${full.representative_files.length}`);
      assert.equal(full.representative_files_truncated, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("미해결 관계가 200건을 넘어도 잘라내지 않고 전부 기록한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-unresolved-"));
    try {
      /* 후보 클래스 이름에 한정자(target)가 포함되게 한다 — 선언 타입을 모르는 한정자는
       * id 부분 문자열 근사 매칭으로 좁히는데(2026-08-19), 매칭 0건이면 "전부 아님"으로
       * 판정해 미해결로도 남기지 않는다. 이 테스트의 목적은 그 휴리스틱이 아니라
       * "200건 초과 시 잘라내지 않음"이므로 필터에서 살아남는 진짜 모호 케이스로 만든다. */
      const calls = Array.from({ length: 250 }, (_, i) => `  target.run(${i});`).join("\n");
      write(root, "src/ambiguous.ts", `class FirstTarget {\n  run(value: number) {}\n}\nclass SecondTarget {\n  run(value: number) {}\n}\nexport function caller(target: unknown) {\n${calls}\n}\n`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const lines = readFileSync(join(root, "_workspace", "index", "_unresolved.jsonl"), "utf8").trim().split(/\r?\n/);
      assert.equal(lines.length, 250);
      assert.equal(json(root, "_meta.json").unresolved_count, 250);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("같은 애매함이 반복되는 미해결 관계는 발생 위치가 아니라 고유 패턴으로 그룹핑된다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-unresolved-group-"));
    try {
      /* 위 "200건을 넘어도 잘라내지 않는다" 테스트와 동일한 진짜 모호 케이스를 재사용한다 —
       * target.run(...)이 250곳에서 호출되지만 전부 같은 (표현식, candidates) 조합이므로
       * 그룹은 정확히 1개여야 한다(실사용 세션에서 확인한 패턴: 발생 위치 수백~수천 건이
       * 고유 패턴 몇 개로 수렴). */
      const calls = Array.from({ length: 250 }, (_, i) => `  target.run(${i});`).join("\n");
      write(root, "src/ambiguous.ts", `class FirstTarget {\n  run(value: number) {}\n}\nclass SecondTarget {\n  run(value: number) {}\n}\nexport function caller(target: unknown) {\n${calls}\n}\n`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const groupsDoc = json(root, "_unresolved_groups.json");
      assert.equal(groupsDoc.groups.length, 1, `동일 패턴 250건이 그룹 1개로 묶여야 함: ${JSON.stringify(groupsDoc._meta)}`);
      const [group] = groupsDoc.groups;
      assert.equal(group.kind, "ambiguous_call");
      assert.equal(group.occurrence_count, 250);
      assert.equal(group.occurrences.length, 250, "그룹 상한(2000) 안이므로 occurrences를 생략하면 안 됨");
      assert.equal(groupsDoc._meta.decidable_raw_count, 250);
      assert.equal(groupsDoc._meta.total_occurrences, 250);

      const analysisInput = json(root, "_analysis_input.json");
      assert.equal(analysisInput.coverage.unresolved_decidable_count, 250, "발생 위치 기준 카운트는 그대로 유지");
      assert.equal(analysisInput.coverage.unresolved_decidable_group_count, 1, "그룹 기준 카운트가 실제 판정 횟수를 반영해야 함");
      assert.equal(analysisInput.analyzer_contract.process_all_unresolved, true);
      assert.equal(analysisInput.evidence.unresolved_groups, "_workspace/index/_unresolved_groups.json");

      const unresolvedLines = readFileSync(join(root, "_workspace", "index", "_unresolved.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      assert.equal(unresolvedLines.length, 250, "_unresolved.jsonl 감사 원본은 발생 위치 수만큼 그대로 유지");
      assert.ok(unresolvedLines.every((item) => item.group_id === group.group_id), "모든 발생 위치가 같은 group_id를 가리켜야 함");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("서로 다른 애매함 패턴은 별개 그룹으로 나뉜다 (회귀 가드)", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-unresolved-group-distinct-"));
    try {
      write(root, "src/ambiguous.ts", `class FirstTarget {
  run(value: number) {}
  read(value: number) {}
}
class SecondTarget {
  run(value: number) {}
  read(value: number) {}
}
export function caller(target: unknown) {
  target.run(1);
  target.run(2);
  target.read(1);
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const groupsDoc = json(root, "_unresolved_groups.json");
      assert.equal(groupsDoc.groups.length, 2, `run(...)/read(...)는 서로 다른 패턴이라 그룹도 2개여야 함: ${JSON.stringify(groupsDoc.groups.map((g) => g.key_field))}`);
      const runGroup = groupsDoc.groups.find((g) => g.key_field.includes(".run("));
      const readGroup = groupsDoc.groups.find((g) => g.key_field.includes(".read("));
      assert.equal(runGroup?.occurrence_count, 2);
      assert.equal(readGroup?.occurrence_count, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("DDL FK·인덱스와 MyBatis JOIN 관계·mapper 사용처를 결정적으로 전수 추출한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-db-relations-"));
    try {
      write(root, "src/main/java/com/acme/OrderMapper.java", `package com.acme;
public interface OrderMapper {
  void findOrders();
  void findTenantOrders();
}
`);
      write(root, "src/main/resources/mapper/OrderMapper.xml", `<mapper namespace="com.acme.OrderMapper">
  <select id="findOrders">
    SELECT O.ORDER_ID, U.USER_NAME
      FROM TBL_ORDER O
      JOIN TBL_USER U ON O.USER_ID = U.USER_ID
  </select>
  <select id="findTenantOrders">
    SELECT O.ORDER_ID
      FROM TBL_ORDER O, TBL_TENANT T
     WHERE O.TENANT_ID = T.TENANT_ID
  </select>
</mapper>`);
      write(root, "src/main/resources/schema.sql", `CREATE TABLE TBL_USER (
  USER_ID VARCHAR(20) PRIMARY KEY,
  USER_NAME VARCHAR(100)
);
CREATE TABLE TBL_TENANT (
  TENANT_ID VARCHAR(20) PRIMARY KEY
);
CREATE TABLE TBL_ORDER (
  ORDER_ID VARCHAR(20) PRIMARY KEY,
  USER_ID VARCHAR(20),
  TENANT_ID VARCHAR(20),
  CONSTRAINT FK_ORDER_USER FOREIGN KEY (USER_ID) REFERENCES TBL_USER (USER_ID)
);
CREATE UNIQUE INDEX IF NOT EXISTS IDX_ORDER_USER ON TBL_ORDER (USER_ID);
`);

      buildIndex({ root, mode: "init", tier: "Full", config: null });
      const schema = json(root, "schema.json");
      const sqlUsage = json(root, "sql_usage.json");
      const order = schema.tables.find((table) => table.name === "TBL_ORDER");
      assert.ok(order.foreign_keys.some((fk) => fk.name === "FK_ORDER_USER" && fk.references_table === "TBL_USER"), JSON.stringify(order));
      assert.ok(order.indexes.some((index) => index.name === "IDX_ORDER_USER" && index.unique === true), JSON.stringify(order));
      assert.ok(schema.relations.some((relation) => relation.type === "foreign_key" && relation.from_table === "TBL_ORDER" && relation.to_table === "TBL_USER"), JSON.stringify(schema.relations));
      assert.ok(schema.relations.some((relation) => relation.type === "query_join" && relation.from_table === "TBL_ORDER" && relation.to_table === "TBL_USER"), JSON.stringify(schema.relations));
      assert.ok(schema.relations.some((relation) => relation.type === "query_join" && [relation.from_table, relation.to_table].includes("TBL_TENANT")), JSON.stringify(schema.relations));
      assert.ok(sqlUsage.usages.some((usage) => usage.method === "com.acme.OrderMapper.findOrders" && usage.confidence === "HIGH"), JSON.stringify(sqlUsage.usages));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("본문 없는 Mapper 인터페이스 메서드가 호출 종착점이 되고, 구현이 있는 인터페이스는 구현으로 간다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-interface-methods-"));
    try {
      write(root, "src/main/java/com/acme/SampleMapper.java", `package com.acme;
@EgovMapper("sampleMapper")
public interface SampleMapper {
  void insertSample(SampleVO vo);
  List<?> selectSampleList(SampleVO vo);
  @Options(useGeneratedKeys = true)
  int countSample(@Param("vo") SampleVO vo) throws Exception;
  int MAX = 10;
  default String label(SampleVO vo) { return helper(vo); }
}
`);
      write(root, "src/main/java/com/acme/SampleService.java", `package com.acme;
public interface SampleService {
  void insertSample(SampleVO vo);
  void unusedDeclaration();
}
`);
      write(root, "src/main/java/com/acme/SampleServiceImpl.java", `package com.acme;
public class SampleServiceImpl implements SampleService {
  @Resource(name = "sampleMapper")
  private SampleMapper sampleMapper;
  public void insertSample(SampleVO vo) { sampleMapper.insertSample(vo); }
  public void unusedDeclaration() {}
}
`);
      write(root, "src/main/java/com/acme/SampleController.java", `package com.acme;
@Controller
public class SampleController {
  @Resource(name = "sampleService")
  private SampleService sampleService;
  @PostMapping("/addSample.do")
  public String addSample(SampleVO vo) { sampleService.insertSample(vo); return "ok"; }
}
`);
      write(root, "src/main/java/com/acme/BaseJob.java", `package com.acme;
public abstract class BaseJob {
  protected abstract void doRun(String arg);
  public void run() { doRun("x"); }
}
`);
      write(root, "src/main/resources/mapper/Sample.xml", `<mapper namespace="com.acme.SampleMapper">
  <insert id="insertSample">INSERT INTO SAMPLE (ID) VALUES (#{id})</insert>
</mapper>`);

      buildIndex({ root, mode: "init", tier: "Full", config: null });
      const graph = json(root, "call_graph.json");
      const mapper = json(root, "symbols.json").symbols.find((item) => item.id === "com.acme.SampleMapper");
      assert.equal(mapper.methods.map((item) => item.name).sort().join(","), "countSample,insertSample,label,selectSampleList", JSON.stringify(mapper.methods));
      assert.ok(mapper.methods.filter((item) => item.name !== "label").every((item) => item.abstract), "본문 없는 선언은 abstract로 표시");
      assert.ok(!graph.nodes.some((item) => item.id.endsWith(".helper") && item.abstract), "default 메서드 본문의 return 문을 선언으로 읽지 않는다");
      const calls = graph.edges.filter((item) => item.type === "call").map((item) => `${item.from} -> ${item.to}`);
      assert.ok(calls.includes("com.acme.SampleServiceImpl.insertSample -> com.acme.SampleMapper.insertSample"), calls.join("\n"));
      assert.ok(calls.includes("com.acme.SampleController.addSample -> com.acme.SampleServiceImpl.insertSample"), calls.join("\n"));
      assert.ok(calls.includes("com.acme.BaseJob.run -> com.acme.BaseJob.doRun"), calls.join("\n"));
      const unresolvedPath = join(root, "_workspace", "index", "_unresolved.jsonl");
      const unresolved = existsSync(unresolvedPath) ? readFileSync(unresolvedPath, "utf8").trim() : "";
      assert.ok(!unresolved.includes("insertSample"), `선언과 구현이 함께 있어도 모호한 호출로 남지 않는다: ${unresolved}`);
      const deadPath = join(root, "_workspace", "index", "dead_code.json");
      const dead = (existsSync(deadPath) ? json(root, "dead_code.json").unused_methods : []).map((item) => item.id);
      assert.ok(!dead.includes("com.acme.SampleService.unusedDeclaration"), "본문 없는 선언은 죽은 코드 후보가 아니다");
      const endpoint = json(root, "api_contract.json").endpoints.find((item) => item.path_pattern === "/addSample.do");
      for (const id of [endpoint.id, "POST /addSample.do"]) {
        const traced = COMMANDS.trace({ root, indexDir: join(root, "_workspace", "index"), id, depth: 3, limit: 20 });
        assert.equal(traced.resolved_start, "com.acme.SampleController.addSample", `엔드포인트로 물어도 핸들러에서 시작한다: ${id}`);
        assert.ok(traced.items.some((item) => item.path.at(-1) === "com.acme.SampleMapper.insertSample"), JSON.stringify(traced.items));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("Spring XML 선언형 트랜잭션(tx:advice + aop:advisor)을 pointcut 에 걸리는 메서드의 경계로 만든다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-xml-tx-"));
    try {
      write(root, "src/main/java/com/acme/order/service/impl/OrderServiceImpl.java", `package com.acme.order.service.impl;
public class OrderServiceImpl implements OrderService {
  public void insertOrder(OrderVO vo) { save(vo); }
  public OrderVO getOrder(String id) { return null; }
  private void save(OrderVO vo) {}
}
`);
      write(root, "src/main/java/com/acme/order/service/impl/OrderDaoImpl.java", `package com.acme.order.service.impl;
public class OrderDaoImpl {
  public void write(OrderVO vo) {}
}
`);
      write(root, "src/main/java/com/acme/order/web/OrderController.java", `package com.acme.order.web;
public class OrderController {
  public String add(OrderVO vo) { return "ok"; }
}
`);
      write(root, "src/main/java/com/acme/batch/BatchJobImpl.java", `package com.acme.batch;
public class BatchJobImpl {
  public void run() {}
}
`);
      write(root, "src/main/resources/spring/context-transaction.xml", `<beans xmlns:tx="http://www.springframework.org/schema/tx" xmlns:aop="http://www.springframework.org/schema/aop">
  <tx:advice id="txAdvice" transaction-manager="txManager">
    <tx:attributes>
      <tx:method name="get*" read-only="true"/>
      <tx:method name="*" rollback-for="Exception"/>
    </tx:attributes>
  </tx:advice>
  <aop:config>
    <aop:pointcut id="requiredTx" expression="execution(* com.acme..impl.*Impl.*(..)) &amp;&amp; !execution(* com.acme..*DaoImpl.*(..))"/>
    <aop:advisor advice-ref="txAdvice" pointcut-ref="requiredTx"/>
    <!-- <aop:advisor advice-ref="txAdvice" pointcut="execution(* com.acme..web.*.*(..))"/> -->
    <aop:advisor advice-ref="txAdvice" pointcut="bean(*Job*)"/>
  </aop:config>
</beans>`);

      buildIndex({ root, mode: "init", tier: "Full", config: null });
      const boundaries = json(root, "transactions.json").boundaries;
      const byMethod = new Map(boundaries.map((item) => [item.entry_method, item]));
      const insert = byMethod.get("com.acme.order.service.impl.OrderServiceImpl.insertOrder");
      assert.ok(insert, JSON.stringify(boundaries));
      assert.equal(insert.marker, "aop:advisor");
      assert.equal(insert.propagation, "REQUIRED");
      assert.equal(insert.rollback_for.join(","), "Exception");
      assert.equal(insert.file, "src/main/java/com/acme/order/service/impl/OrderServiceImpl.java");
      assert.equal(insert.config_file, "src/main/resources/spring/context-transaction.xml");
      assert.equal(insert.config_line, 10);
      assert.equal(byMethod.get("com.acme.order.service.impl.OrderServiceImpl.getOrder")?.read_only, true, "get* 가 * 보다 먼저 걸린다");
      assert.ok(!byMethod.has("com.acme.order.service.impl.OrderServiceImpl.save"), "private 메서드는 프록시가 가로채지 않는다");
      assert.ok(!byMethod.has("com.acme.order.service.impl.OrderDaoImpl.write"), "!execution(...) 으로 뺀 대상");
      assert.ok(!byMethod.has("com.acme.order.web.OrderController.add"), "주석 처리한 advisor 는 규칙이 아니다");
      assert.ok(!byMethod.has("com.acme.batch.BatchJobImpl.run"), "정적으로 판정할 수 없는 bean() 은 잇지 않는다");
      const answer = COMMANDS.transaction({ root, indexDir: join(root, "_workspace", "index"), file: "OrderServiceImpl.java", limit: 10 });
      assert.ok(answer.items.every((item) => item.config_file && item.pointcut), JSON.stringify(answer.items));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("프레임워크 타입 필드 호출을 XML 빈 노드로 잇고, trace 가 빈 정의(property)를 함께 준다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-xml-beans-"));
    try {
      write(root, "src/main/java/com/acme/SampleServiceImpl.java", `package com.acme;
import org.egovframe.rte.fdl.idgnr.EgovIdGnrService;
public class SampleServiceImpl {
  @Resource(name = "egovIdGnrService")
  private EgovIdGnrService idService;
  private EgovIdGnrService plain;
  public void insertSample() {
    String id = idService.getNextStringId();
    EgovIdGnrService local = null;
    local.getNextStringId();
  }
}
`);
      write(root, "src/main/resources/spring/context-idgen.xml", `<beans>
  <!-- <bean name="egovIdGnrService" class="com.old.Commented"/> -->
  <bean name="egovIdGnrService,idGen" class="org.egovframe.rte.fdl.idgnr.impl.EgovTableIdGnrServiceImpl" destroy-method="destroy">
    <property name="strategy" ref="mixPrefixSample"/>
    <property name="table" value="IDS"/>
    <property name="tableName"><value>SAMPLE</value></property>
    <property name="helper">
      <bean class="com.acme.Inner"><property name="innerOnly" value="x"/></bean>
    </property>
  </bean>
  <bean id="mixPrefixSample" class="org.egovframe.rte.fdl.idgnr.impl.strategy.EgovIdGnrStrategyImpl">
    <property name="prefix" value="SAMPLE-"/>
    <property name="cipers" value="5"/>
  </bean>
</beans>`);

      buildIndex({ root, mode: "init", tier: "Full", config: null });
      const graph = json(root, "call_graph.json");
      const bean = graph.nodes.find((item) => item.id === "bean:egovIdGnrService");
      assert.equal(bean?.class, "org.egovframe.rte.fdl.idgnr.impl.EgovTableIdGnrServiceImpl", JSON.stringify(graph.nodes.filter((item) => item.type === "spring_bean")));
      assert.equal(bean.line, 3);
      assert.equal(bean.properties.map((item) => `${item.name}=${item.ref || item.value}`).join(","), "strategy=mixPrefixSample,table=IDS,tableName=SAMPLE", "중첩 빈의 property 는 바깥 빈 것이 아니다");
      const beanCalls = graph.edges.filter((item) => item.type === "bean_call");
      assert.equal(beanCalls.length, 1, `지역 변수 호출은 빈으로 잇지 않는다: ${JSON.stringify(beanCalls)}`);
      assert.equal(beanCalls[0].from, "com.acme.SampleServiceImpl.insertSample");
      assert.equal(beanCalls[0].member, "getNextStringId");
      assert.ok(graph.edges.some((item) => item.type === "bean_ref" && item.from === "bean:egovIdGnrService" && item.to === "bean:mixPrefixSample" && item.property === "strategy"));
      const traced = COMMANDS.trace({ root, indexDir: join(root, "_workspace", "index"), id: "SampleServiceImpl.insertSample", depth: 3, limit: 20 });
      assert.ok(traced.items.some((item) => item.leaf.to === "bean:egovIdGnrService" && item.leaf.member === "getNextStringId"), JSON.stringify(traced.items));
      assert.equal(traced.beans.find((item) => item.id === "bean:mixPrefixSample")?.properties.find((item) => item.name === "prefix")?.value, "SAMPLE-");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("유니코드 이스케이프 메시지 파일과 JSP 의 spring:message 참조로 화면을 한글로 찾고, 여러 낱말은 낱말마다 맞춘다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-message-terms-"));
    try {
      /* 화면이 쓰는 코드를 41번째 이후에 둔다 — 용어집 파일당 상한(40)과 무관하게 풀려야 한다. */
      const filler = Array.from({ length: 45 }, (_, i) => `filler.${i}=\\uac12${String.fromCharCode(0xac00 + i)}`).join("\n");
      write(root, "src/main/resources/message/message-common.properties", `${filler}\nbutton.create=\\ub4f1\\ub85d\ntitle.sample=\\uae30\\ubcf8 \\uac8c\\uc2dc\\ud310 \\ubaa9\\ub85d\n`);
      write(root, "src/main/resources/message/message-common_ko.properties", `button.create=\\ub4f1\\ub85d\n`);
      write(root, "src/main/resources/message/message-common_en.properties", `button.create=Create\n`);
      write(root, "src/main/webapp/WEB-INF/jsp/sample/egovSampleRegister.jsp", `<%@ taglib prefix="spring" uri="http://www.springframework.org/tags" %>
<html><head>
<title>Sample <spring:message code="button.create" /></title>
</head><body>
<a href="#" onclick="sampleAdd()"><spring:message code='button.create'/></a>
<spring:message code="\${dynamicCode}"/>
</body></html>
`);
      write(root, "src/main/webapp/WEB-INF/jsp/sample/egovSampleList.jsp", `<html><head><title><spring:message code="title.sample"/></title></head><body></body></html>
`);

      buildIndex({ root, mode: "init", tier: "Full", config: null });
      const entries = json(root, "glossary.json").entries;
      const register = entries.filter((item) => item.file.endsWith("egovSampleRegister.jsp"));
      assert.ok(register.some((item) => item.term === "등록" && item.kind === "title" && item.line === 3 && item.symbol === "button.create"), JSON.stringify(register));
      assert.ok(register.some((item) => item.term === "등록" && item.kind === "label" && item.line === 5), "제목 밖의 참조는 라벨");
      assert.equal(register.filter((item) => item.term === "등록" && item.kind === "label").length, 1, "같은 파일·종류·낱말은 한 번만");
      assert.ok(!register.some((item) => item.term === "Create"), "_en 은 한글 라벨이 아니다");
      assert.ok(entries.some((item) => item.file.endsWith("egovSampleList.jsp") && item.term === "기본 게시판 목록" && item.kind === "title"), "41번째 이후 코드도 풀린다");

      const result = COMMANDS.search({ root, indexDir: join(root, "_workspace", "index"), q: "샘플 등록", limit: 20 });
      assert.equal(result.features.groups[0].files[0].file, "src/main/webapp/WEB-INF/jsp/sample/egovSampleRegister.jsp", JSON.stringify(result.features));
      assert.equal(result.features.unmatched_words.join(","), "샘플");
      const phrase = COMMANDS.search({ root, indexDir: join(root, "_workspace", "index"), q: "등록", limit: 20 });
      assert.ok(!phrase.features.unmatched_words, "낱말 하나면 안 맞은 낱말을 따로 알리지 않는다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("ASP.NET Core의 controller route·생성자 DI·트랜잭션 경계를 추출한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-dotnet-"));
    try {
      write(root, "Controllers/OrdersController.cs", `using Microsoft.AspNetCore.Mvc;
[Route("api/[controller]")]
public class OrdersController : ControllerBase {
  private readonly OrderService service;
  public OrdersController(OrderService service) { this.service = service; }
  [HttpPost("{id}/cancel")]
  public void Cancel(int id) { using var tx = new TransactionScope(); service.Cancel(id); }
}
public class OrderService { public void Cancel(int id) {} }
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const api = json(root, "api_contract.json");
      const graph = json(root, "call_graph.json");
      assert.ok(api.endpoints.some((item) => item.path_pattern === "/api/Orders/{param}/cancel"), JSON.stringify(api.endpoints));
      assert.ok(graph.edges.some((item) => item.type === "inject" && item.to.endsWith("OrderService")), JSON.stringify(graph.edges));
      assert.ok(json(root, "transactions.json").boundaries.some((item) => item.entry_method.endsWith("OrdersController.Cancel")));
      assert.ok(json(root, "_meta.json").adapter_coverage.active_adapters.some((item) => item.id === "aspnet-core"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("WinForms designer의 정규화된 delegate와 React JSX 이벤트를 handler에 연결한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-ui-events-"));
    try {
      write(root, "Desktop/MainForm.Designer.cs", `using System.Windows.Forms;
public partial class MainForm : Form {
  public void InitializeComponent() { this.btnSave.Click += new System.EventHandler(this.btnSave_Click); }
  private void btnSave_Click(object sender, System.EventArgs e) { Save(); }
  private void Save() {}
}`);
      write(root, "Web/Order.tsx", `export function saveOrder() { return 1; }
export function Order() { return <button onClick={saveOrder}>Save</button>; }
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const edges = json(root, "call_graph.json").edges;
      assert.ok(edges.some((item) => item.type === "ui_event" && item.to.endsWith("MainForm.btnSave_Click")), JSON.stringify(edges));
      assert.ok(edges.some((item) => item.type === "ui_event" && item.to.endsWith("saveOrder")), JSON.stringify(edges));
      const coverage = json(root, "_meta.json").adapter_coverage;
      assert.equal(assessTargetCoverage(coverage, "Desktop/MainForm.Designer.cs").decision, "READ", "generated Designer는 원문 확인 후 진행(READ)");
      assert.equal(coverage.full_files + coverage.partial_files, 2, "파일별 coverage 합계가 중복되지 않음");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("Nexacro XFDL의 화면·Dataset·이벤트·transaction과 API 소비처를 인덱싱한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-nexacro-"));
    try {
      write(root, "forms/Order.xfdl", `<FDL><Form id="OrderForm" titletext="Order" onload="form_onload">
<Dataset id="dsOrder"><ColumnInfo><Column id="ORDER_ID" type="STRING"/></ColumnInfo></Dataset>
<Button id="btnSave" onclick="btnSave_onclick"/>
<Script><![CDATA[
this.form_onload = function(obj,e) {};
this.btnSave_onclick = function(obj,e) { this.transaction("saveOrder", "svc::/orders/save.do", "in=dsOrder:U", "out=dsResult", "", "fnCallback"); };
this.fnCallback = function(svcId,errCode,errMsg) {};
]]></Script></Form></FDL>`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const flow = json(root, "ui_flow.json");
      assert.equal(flow.screens[0].id, "OrderForm");
      assert.ok(flow.datasets.some((item) => item.id === "dsOrder" && item.columns.some((column) => column.name === "ORDER_ID")), JSON.stringify(flow.datasets));
      assert.ok(flow.events.some((item) => item.handler === "btnSave_onclick"));
      assert.ok(flow.transactions.some((item) => item.service_id === "saveOrder" && item.callback === "fnCallback"));
      assert.ok(json(root, "api_contract.json").consumers.some((item) => item.call_type === "nexacro-transaction" && item.path_pattern === "/orders/save.do"));
      assert.ok(json(root, "call_graph.json").edges.some((item) => item.type === "ui_event" && item.to.endsWith("btnSave_onclick")), "XFDL event→Script handler 연결");
      const target = assessTargetCoverage(json(root, "_meta.json").adapter_coverage, "forms/Order.xfdl");
      assert.equal(target.decision, "READ", "XFDL 부분 해석은 원문 확인 후 진행(READ)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 2026-08-15 실사고 회귀 — EUC-KR로 저장된 레거시 Struts 설정.
   * 전부 UTF-8로 읽던 시절에는 한글 주석이 U+FFFD로 깨졌고, path 뒤에 type이 오는 한 줄짜리
   * action만 잡혀 나머지 매핑이 통째로 누락됐다.
   */
  register("EUC-KR 레거시 설정을 선언 인코딩으로 읽고 순서 무관하게 action을 추출한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-euckr-"));
    try {
      writeBytes(root, "WEB-INF/config/struts-config.xml", Buffer.from(EUCKR_STRUTS_HEX, "hex"));
      /* 같은 트리의 UTF-8 파일은 그대로 UTF-8로 읽혀야 한다 — 레거시 폴백이 번지면 안 된다. */
      write(root, "src/DemandService.java", `package com.acme;
class DemandService { public void save() { /* 수요조사 저장 */ } }
`);
      /* euc-kr이라 선언했지만 실제로는 UTF-8로 저장된 파일 — 선언보다 바이트가 우선이다. */
      write(root, "WEB-INF/config/mislabeled.xml", `<?xml version="1.0" encoding="euc-kr"?>
<root><note>실제로는 UTF-8로 저장된 설정</note></root>
`);

      buildIndex({ root, mode: "init", tier: "Standard", config: null });

      const meta = json(root, "_meta.json");
      assert.equal(meta.encoding.by_encoding["euc-kr"], 1, JSON.stringify(meta.encoding));
      assert.ok(meta.encoding.declared_non_utf8.includes("WEB-INF/config/struts-config.xml"), "EUC-KR 파일이 기록되지 않음");
      assert.equal(meta.encoding.guessed_count, 0, "선언이 있는데 추측으로 읽음");

      const paths = json(root, "api_contract.json").endpoints.map((item) => item.path);
      assert.ok(paths.includes("/back/demand/list"), `path 우선 순서: ${paths}`);
      assert.ok(paths.includes("/back/demand/save"), `type 우선 순서: ${paths}`);
      assert.ok(paths.includes("/back/demand/help"), `forward 전용: ${paths}`);
      assert.ok(!paths.includes("/back/demand/legacy"), "주석 처리된 action을 살아 있는 매핑으로 셈");

      /* 인덱스 어디에도 U+FFFD가 남으면 안 된다 — 이게 이 회귀의 본체다. */
      for (const name of readdirSync(join(root, "_workspace", "index"))) {
        const raw = readFileSync(join(root, "_workspace", "index", name), "utf8");
        assert.ok(!raw.includes("�"), `${name}에 깨진 문자가 남음`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 2026-08-16 실사고 회귀 — 벤더/미니파이 JS를 업무 코드로 세던 문제.
   * xu25-client에서 ckeditor·fck_editor·jquery-ui가 전부 인덱싱돼 노드 34,674개 중 80%가
   * 고아가 되고 dead_code 31,572건이 거짓양성으로 나왔다.
   */
  register("벤더 경로·미니파이 파일을 인덱스에서 제외하고 사유를 기록한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-vendor-"));
    try {
      // 1) 경로로 잡히는 벤더 (node_modules 관행을 안 쓰는 레거시 배치)
      write(root, "html/ckeditor/ckeditor.js", "function editorInit(){ return 1; } ".repeat(80));
      // 2) 파일명으로 잡히는 벤더
      write(root, "html/script/app.min.js", "function bundled(){ return 2; } ".repeat(80));
      // 3) 이름·경로로는 못 잡고 내용으로만 잡히는 미니파이 번들 (한 줄 48KB)
      write(root, "html/script/custom.js", "var a=1;".repeat(6000));
      // 4) 버전이 박힌 배포본
      write(root, "html/script/jquery-1.5.2.js", "function legacyLib(){ return 3; } ".repeat(80));
      // 5) 라이브러리 이름을 접두사로 쓴 *업무* 파일 — 잘리면 안 된다.
      //    실측(2026-08-16)에서 jquery.add.js가 실제로는 배너 슬라이더 업무 코드였다.
      write(root, "html/script/js/jquery.add.js", `function startBanner(){ return rotateBanner(); }
function rotateBanner(){ return true; }
`);
      // 6) 진짜 업무 코드 — 절대 빠지면 안 된다
      write(root, "html/script/order.js", `function submitOrder(){ return validateOrder(); }
function validateOrder(){ return true; }
`);

      buildIndex({ root, mode: "init", tier: "Standard", config: null });

      const excluded = json(root, "_meta.json").excluded_sources;
      assert.equal(excluded.count, 4, JSON.stringify(excluded));
      assert.equal(excluded.by_reason["vendor-versioned"], 1, JSON.stringify(excluded.by_reason));
      assert.ok(!excluded.files.some((f) => f.includes("jquery.add.js")), `업무 파일이 벤더로 오탐: ${excluded.files}`);
      assert.equal(excluded.by_reason["vendor-path"], 1, JSON.stringify(excluded.by_reason));
      assert.equal(excluded.by_reason["vendor-filename"], 1, JSON.stringify(excluded.by_reason));
      assert.equal(excluded.by_reason["minified"], 1, JSON.stringify(excluded.by_reason));
      assert.ok(excluded.files.some((f) => f.startsWith("html/ckeditor/ckeditor.js")), JSON.stringify(excluded.files));

      const ids = json(root, "symbols.json").symbols.map((item) => item.id);
      assert.ok(ids.some((id) => id.includes("submitOrder")), "업무 코드가 인덱싱되지 않음");
      assert.ok(!ids.some((id) => id.includes("editorInit")), "벤더 경로가 인덱싱됨");
      assert.ok(!ids.some((id) => id.includes("bundled")), "min.js가 인덱싱됨");
      assert.ok(!ids.some((id) => id.includes("legacyLib")), "버전 박힌 배포본이 인덱싱됨");
      assert.ok(ids.some((id) => id.includes("startBanner")), "라이브러리 이름을 쓴 업무 파일이 제외됨");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 테스트 파일이 업무 코드와 동일하게 전량 인덱싱돼 call_graph.json을 부풀리던 문제(2026 조사).
   * 벤더 필터와 같은 원칙 — 디렉터리는 세그먼트 완전 일치, 파일명은 빌드 도구 강제 규약만.
   */
  register("테스트 파일·디렉터리를 인덱스에서 제외하고 사유를 기록한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-test-"));
    try {
      // 1) Maven/Gradle 표준 레이아웃 — 디렉터리 세그먼트로 잡힘
      write(root, "src/test/java/com/foo/OrderServiceTest.java", `class OrderServiceTest { void checkOrder(){ verifyOrder(); } void verifyOrder(){} }`);
      // 2) JS/TS 파일명 규약
      write(root, "src/order/OrderService.test.ts", `function testOrder(){ return assertOrder(); }
function assertOrder(){ return true; }`);
      // 3) Go 툴체인 강제 규약
      write(root, "pkg/order/order_test.go", `func TestOrder(t *testing.T) { checkOrder() }
func checkOrder() {}`);
      // 4) pytest 관행 (test_ 접두사) — 디렉터리로도 잡히는 경우
      write(root, "app/tests/test_order.py", `def test_order():
    return validate_test_order()
def validate_test_order():
    return True`);
      // 5) 세그먼트 이름이 다른 업무 폴더 — 잘리면 안 된다 (벤더의 jquery.add.js와 같은 자리)
      write(root, "src/main/java/com/foo/abtest/AbTestService.java", `class AbTestService { void runVariant(){ pickBucket(); } void pickBucket(){} }`);
      // 6) 파일명이 "Test"로 시작하지 않고 우연히 포함만 하는 업무 파일 — 잘리면 안 된다
      write(root, "src/main/java/com/foo/Testimony.java", `class Testimony { void record(){ persist(); } void persist(){} }`);
      // 7) 진짜 업무 코드 — 절대 빠지면 안 된다
      write(root, "src/main/java/com/foo/OrderService.java", `class OrderService { void submitOrder(){ validateOrder(); } void validateOrder(){} }`);

      buildIndex({ root, mode: "init", tier: "Standard", config: null });

      const excluded = json(root, "_meta.json").excluded_sources;
      assert.equal(excluded.by_reason["test-path"], 2, JSON.stringify(excluded.by_reason)); // src/test/java, app/tests
      assert.equal(excluded.by_reason["test-filename"], 2, JSON.stringify(excluded.by_reason)); // .test.ts, _test.go
      assert.ok(!excluded.files.some((f) => f.includes("AbTestService")), `업무 파일이 테스트로 오탐: ${excluded.files}`);
      assert.ok(!excluded.files.some((f) => f.includes("Testimony")), `업무 파일이 테스트로 오탐: ${excluded.files}`);

      // 클래스 메서드는 symbols.json 최상위가 아니라 class.methods[]에 중첩되므로(owner 있는 메서드),
      // 노드 유무는 call_graph.json(클래스+메서드를 owner 무관 전부 평탄화)으로 확인한다.
      const ids = json(root, "call_graph.json").nodes.map((item) => item.id);
      assert.ok(ids.some((id) => id.includes("submitOrder")), "업무 코드가 인덱싱되지 않음");
      assert.ok(ids.some((id) => id.includes("pickBucket")), "abtest 업무 폴더가 테스트로 오탐돼 제외됨");
      assert.ok(ids.some((id) => id.includes("persist")), "Testimony 업무 파일이 테스트로 오탐돼 제외됨");
      assert.ok(!ids.some((id) => id.includes("checkOrder")), "Maven 표준 테스트 경로가 인덱싱됨");
      assert.ok(!ids.some((id) => id.includes("testOrder")), "*.test.ts가 인덱싱됨");
      assert.ok(!ids.some((id) => id.includes("TestOrder")), "Go _test.go가 인덱싱됨");
      assert.ok(!ids.some((id) => id.includes("test_order") || id.includes("validate_test_order")), "pytest tests/ 디렉터리가 인덱싱됨");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("test_exclude: false면 테스트 파일 제외를 끌 수 있다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-test-optout-"));
    try {
      write(root, "src/test/java/com/foo/OrderServiceTest.java", `class OrderServiceTest { void checkOrder(){} }`);
      // loadConfig()는 config를 파일 경로로만 받는다(_workspace/indexer-config.json 기본값) — 객체 직접 전달 불가.
      write(root, "_workspace/indexer-config.json", JSON.stringify({ test_exclude: false }));

      buildIndex({ root, mode: "init", tier: "Standard", config: null });

      const excluded = json(root, "_meta.json").excluded_sources;
      assert.equal(excluded.by_reason["test-path"] || 0, 0, JSON.stringify(excluded.by_reason));

      const ids = json(root, "call_graph.json").nodes.map((item) => item.id);
      assert.ok(ids.some((id) => id.includes("checkOrder")), "test_exclude: false인데도 제외됨");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 2026-08-16 실사고 회귀 — DDL이 없는 레거시(.sql 0개, 쿼리는 전부 XML)에서 schema.json이
   * tables=0으로 비던 문제. sql_usage에는 이미 테이블명이 들어 있으므로 그것을 집계한다.
   */
  register("DDL이 없으면 sql_usage에서 스키마를 유도하고 의사테이블을 걸러낸다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-derived-"));
    try {
      write(root, "WEB-INF/config/query/query-course.xml", `<mapper namespace="Course">
  <select id="list">SELECT Z.* FROM( SELECT ROWNUM RO, A.* FROM( SELECT CRS_NO FROM TB_LS_CRS A, TB_LS_CRS_SESS B ) A ) Z</select>
  <select id="count">SELECT COUNT(*) FROM TB_LS_CRS</select>
  <select id="now">SELECT SYSDATE FROM DUAL</select>
</mapper>`);

      buildIndex({ root, mode: "init", tier: "Standard", config: null });

      const sqlUsage = json(root, "sql_usage.json");
      const allTables = sqlUsage.sqls.flatMap((item) => item.tables);
      assert.ok(!allTables.some((n) => /^(rownum|dual|sysdate)$/i.test(n)), `의사테이블이 남음: ${allTables}`);

      const schema = json(root, "schema.json");
      assert.equal(schema._meta.source, "derived-from-sql", JSON.stringify(schema._meta));
      const names = schema.tables.map((item) => item.name.toUpperCase());
      assert.ok(names.includes("TB_LS_CRS"), JSON.stringify(names));
      assert.ok(names.includes("TB_LS_CRS_SESS"), JSON.stringify(names));
      const crs = schema.tables.find((item) => item.name.toUpperCase() === "TB_LS_CRS");
      assert.equal(crs.origin, "derived-from-sql");
      assert.equal(crs.confidence, "MEDIUM");
      assert.ok(crs.usage_count >= 2, `usage_count=${crs.usage_count}`);
      assert.ok(Array.isArray(crs.columns) && crs.columns.length === 0, "DDL 없이 컬럼을 지어냄");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("등록되지 않은 확장자는 변경 안전 게이트가 HOLD한다", () => {
    const result = assessTargetCoverage({ extensions: [], unsupported_files: [] }, "legacy/Screen.unknown");
    assert.equal(result.decision, "HOLD");
    assert.equal(result.level, "UNSUPPORTED");
  });

  register("애너테이션이 아니라 실제 메서드를 심볼로 잡는다 (Spring MVC 컨트롤러)", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-anno-"));
    try {
      write(root, "src/OrderController.java", `package kr.co.demo;
@Controller
@RequestMapping("/order")
public class OrderController {
  @Autowired private OrderService orderService;

  @GetMapping("/list")
  public String list(SearchVO vo, Model model) {
    return "order/list";
  }

  @PostMapping("/save")
  public String save(@RequestParam("id") String id, OrderVO vo) {
    orderService.save(vo);
    return "redirect:/order/list";
  }
}
class OrderService { public void save(OrderVO vo) {} }
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const ids = json(root, "call_graph.json").nodes.map((item) => item.id);
      /*
       * `[^;{}]*`가 개행과 괄호를 가리지 않아 `@GetMapping("/list")⏎ public String list(...)` 전체를
       * 하나의 인자 목록으로 삼켰고, 애너테이션 이름이 메서드가 되고 진짜 메서드는 사라졌다.
       * Spring MVC 컨트롤러가 전부 이 형태라 요청 진입점이 통째로 인덱스에서 빠졌다.
       */
      assert.ok(ids.some((id) => id.endsWith("OrderController.list")), `list 메서드: ${JSON.stringify(ids)}`);
      assert.ok(ids.some((id) => id.endsWith("OrderController.save")), `save 메서드: ${JSON.stringify(ids)}`);
      assert.ok(!ids.some((id) => /\.(GetMapping|PostMapping|Controller|RequestMapping|Autowired)$/.test(id)), `애너테이션이 메서드로 잡힘: ${JSON.stringify(ids)}`);
      /* 파라미터 애너테이션(@RequestParam("id"))이 있어도 정상 인식돼야 한다. */
      const endpoints = json(root, "api_contract.json").endpoints.map((item) => `${item.method} ${item.path_pattern}`);
      assert.ok(endpoints.includes("POST /order/save"), `엔드포인트: ${JSON.stringify(endpoints)}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("try-with-resources를 메서드로 잡지 않는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-try-"));
    try {
      write(root, "src/LogUtil.java", `package kr.co.demo;
public class LogUtil {
  public void write(String job) {
    try (FileOutputStream fos = new FileOutputStream("/logs/app.log", true)) {
      fos.write(job.getBytes());
    } catch (Exception e) { }
  }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const ids = json(root, "call_graph.json").nodes.map((item) => item.id);
      assert.ok(ids.some((id) => id.endsWith("LogUtil.write")), `write 메서드: ${JSON.stringify(ids)}`);
      assert.ok(!ids.some((id) => id.endsWith(".try")), `try가 메서드로 잡힘: ${JSON.stringify(ids)}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("이름 붙은 제약과 ALTER TABLE로 건 PK·FK를 읽는다 (오라클 레거시 DDL)", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-ddl-"));
    try {
      write(root, "db/schema.sql", `CREATE TABLE TB_ORDER (
  ID     VARCHAR2(20) NOT NULL,
  MEM_ID VARCHAR2(20),
  CONSTRAINT PK_TB_ORDER PRIMARY KEY (ID)
);
CREATE TABLE TB_MEMBER (
  MEM_ID VARCHAR2(20) NOT NULL,
  NM     VARCHAR2(200)
);
ALTER TABLE TB_MEMBER ADD CONSTRAINT PK_TB_MEMBER PRIMARY KEY (MEM_ID);
ALTER TABLE TB_ORDER ADD CONSTRAINT FK_ORDER_MEM FOREIGN KEY (MEM_ID) REFERENCES TB_MEMBER (MEM_ID);
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const tables = json(root, "schema.json").tables;
      const order = tables.find((item) => item.name === "TB_ORDER");
      const member = tables.find((item) => item.name === "TB_MEMBER");
      /* `CONSTRAINT ... PRIMARY KEY (...)`가 스킵 규칙에 걸려 PK가 통째로 버려지고 있었다. */
      assert.equal(JSON.stringify(order.primary_key), JSON.stringify(["ID"]), "이름 붙은 PK 제약");
      /* ALTER TABLE로 뒤에 거는 형태는 아예 읽지 않았다 — 레거시 DDL에서 매우 흔하다. */
      assert.equal(JSON.stringify(member.primary_key), JSON.stringify(["MEM_ID"]), "ALTER TABLE PK");
      assert.equal(order.foreign_keys.length, 1, `ALTER TABLE FK: ${JSON.stringify(order.foreign_keys)}`);
      assert.equal(order.foreign_keys[0].references_table, "TB_MEMBER");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("엔드포인트 핸들러는 데드 코드 후보에서 제외한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-dead-"));
    try {
      write(root, "src/OrderController.java", `package kr.co.demo;
@Controller
@RequestMapping("/order")
public class OrderController {
  @GetMapping("/list")
  public String list(SearchVO vo) { return "list"; }
}
`);
      write(root, "src/Unused.java", `package kr.co.demo;
public class Unused {
  public void neverCalled() { }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const dead = json(root, "dead_code.json").unused_methods.map((item) => item.id);
      /*
       * endpoint.handler는 전체 id인데 조회는 마지막 segment로 해서 제외가 한 번도 동작하지 않았다.
       * HTTP 진입점은 정의상 in-degree 0이라 컨트롤러 메서드가 전부 데드 코드로 올라왔다.
       */
      assert.ok(!dead.some((id) => id.endsWith("OrderController.list")), `엔드포인트 핸들러가 데드로 분류됨: ${JSON.stringify(dead)}`);
      assert.ok(dead.some((id) => id.endsWith("Unused.neverCalled")), `진짜 미사용은 남아야 함: ${JSON.stringify(dead)}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("한정자를 선언 타입으로 해석해 프레임워크 호출을 LLM 판정에 넘기지 않는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-qual-"));
    try {
      /* 같은 이름의 메서드를 가진 Dao가 여럿 = 이름만으로는 모호한 상황 */
      for (const mod of ["order", "member", "settle"]) {
        const Mod = mod[0].toUpperCase() + mod.slice(1);
        write(root, `src/${Mod}Dao.java`, `package kr.co.demo;
import org.mybatis.spring.SqlSessionTemplate;
public class ${Mod}Dao {
  @Autowired private SqlSessionTemplate sqlSession;
  public void insert(Object vo) { sqlSession.insert("${mod}.insert", vo); }
}
`);
      }
      write(root, "src/OrderService.java", `package kr.co.demo;
public class OrderService {
  @Autowired private OrderDao repo;
  public void save(Object vo) { repo.insert(vo); }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const unresolvedRaw = readFileSync(join(root, "_workspace", "index", "_unresolved.jsonl"), "utf8").trim();
      const unresolved = unresolvedRaw ? unresolvedRaw.split("\n").map((line) => JSON.parse(line)) : [];
      const decidable = unresolved.filter((item) => !item.no_candidates && !item.candidates_omitted);
      /*
       * `sqlSession`은 SqlSessionTemplate(인덱스에 없는 프레임워크 타입)이므로 외부 호출이다.
       * 예전에는 한정자가 어느 후보와도 겹치지 않아 후보 전체(전부 오답)를 판정 대기열에 넣었고,
       * analyzer가 파일을 열어봐도 목록에 정답이 없어 판정 자체가 성립하지 않았다.
       */
      assert.equal(decidable.length, 0, `프레임워크 호출이 판정 대기열에 남음: ${JSON.stringify(decidable.map((item) => item.expression))}`);

      /* 반면 필드 타입이 인덱스에 있으면 이름이 안 겹쳐도(repo ≠ OrderDao) 정확히 해석돼야 한다. */
      const edges = json(root, "call_graph.json").edges;
      assert.ok(
        edges.some((item) => item.from.endsWith("OrderService.save") && item.to.endsWith("OrderDao.insert")),
        `필드 타입 기반 해석 실패: ${JSON.stringify(edges.filter((e) => e.type === "call").map((e) => `${e.from}->${e.to}`))}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("상속 관계 해석 시 implements는 interface만, extends는 interface를 제외한 후보만 대상으로 삼는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-inherit-type-"));
    try {
      /* 이름이 겹치는 interface와 class를 각각 다른 패키지에 둔다 — 이름만으로는 모호하지만
       * implements/extends의 문법상 대상 종류가 다르므로 타입으로 결정론적으로 갈라야 한다. */
      write(root, "src/pkg/a/Repository.java", `package pkg.a;
public interface Repository { void save(); }
`);
      write(root, "src/pkg/b/Repository.java", `package pkg.b;
public class Repository { public void save() {} }
`);
      write(root, "src/pkg/c/OrderRepository.java", `package pkg.c;
public class OrderRepository implements Repository { public void save() {} }
`);
      write(root, "src/pkg/d/ExtendedRepo.java", `package pkg.d;
public class ExtendedRepo extends Repository { }
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const edges = json(root, "call_graph.json").edges.filter((item) => item.type === "inherit");
      assert.ok(
        edges.some((item) => item.from === "pkg.c.OrderRepository" && item.to === "pkg.a.Repository"),
        `implements가 interface 후보로 해석되지 않음: ${JSON.stringify(edges)}`,
      );
      assert.ok(
        edges.some((item) => item.from === "pkg.d.ExtendedRepo" && item.to === "pkg.b.Repository"),
        `extends가 class 후보로 해석되지 않음: ${JSON.stringify(edges)}`,
      );
      const unresolvedRaw = readFileSync(join(root, "_workspace", "index", "_unresolved.jsonl"), "utf8").trim();
      const unresolved = unresolvedRaw ? unresolvedRaw.split("\n").map((line) => JSON.parse(line)) : [];
      const ambiguousInherit = unresolved.filter((item) => item.kind === "ambiguous_inherit");
      assert.equal(ambiguousInherit.length, 0, `타입으로 갈릴 수 있는데도 미해결로 남음: ${JSON.stringify(ambiguousInherit)}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("같은 타입끼리 진짜로 이름이 겹치는 상속은 여전히 ambiguous_inherit로 남는다 (회귀 가드)", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-inherit-collide-"));
    try {
      write(root, "src/pkg/e/Base.java", `package pkg.e;
public class Base { }
`);
      write(root, "src/pkg/f/Base.java", `package pkg.f;
public class Base { }
`);
      write(root, "src/pkg/g/Derived.java", `package pkg.g;
public class Derived extends Base { }
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const unresolvedRaw = readFileSync(join(root, "_workspace", "index", "_unresolved.jsonl"), "utf8").trim();
      const unresolved = unresolvedRaw ? unresolvedRaw.split("\n").map((line) => JSON.parse(line)) : [];
      const ambiguousInherit = unresolved.filter((item) => item.kind === "ambiguous_inherit" && item.from === "pkg.g.Derived");
      assert.equal(ambiguousInherit.length, 1, `진짜 동종 충돌인데 타입 필터가 과하게 해소해버림: ${JSON.stringify(unresolved)}`);
      assert.equal(ambiguousInherit[0].candidates.length, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("대표 파일 목록은 개수가 아니라 바이트 예산으로 제한한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-repbudget-"));
    try {
      /* 컨벤션을 담은 평범한 파일 여러 개 + 생성물처럼 거대한 파일 하나 */
      for (let i = 0; i < 12; i += 1) {
        write(root, `src/Svc${i}.java`, `package kr.co.demo;\npublic class Svc${i} { public void run${i}() { helper${i}(); } }\n`);
      }
      const huge = `package kr.co.demo;\npublic class Generated {\n${"  public void m() { x(); }\n".repeat(20000)}}\n`;
      write(root, "src/Generated.java", huge);
      buildIndex({ root, mode: "init", tier: "Full", config: null });
      const evidence = json(root, "_analysis_input.json").evidence;
      /*
       * 개수 상한(Full=300)만 있던 시절에는 거대 파일이 "1개"로 세어져 그대로 목록에 들어갔고,
       * 실측 픽스처에서 대표 파일 300개가 24.5MB(약 21M 토큰)까지 갔다.
       */
      assert.ok(!evidence.representative_files.includes("src/Generated.java"), "개별 상한을 넘는 파일은 대표에서 제외돼야 함");
      assert.ok(evidence.representative_files.length >= 5, `평범한 파일은 남아야 함: ${evidence.representative_files.length}`);
      assert.ok(evidence.representative_files_bytes > 0, "열람 비용을 알려줘야 함");
      assert.ok(evidence.representative_files_bytes < 1536 * 1024, `Full 바이트 예산 초과: ${evidence.representative_files_bytes}`);
      assert.equal(evidence.representative_files_skipped.oversized, 1, "제외 사유가 집계돼야 함");
      assert.equal(json(root, "_analysis_input.json").analyzer_contract.representative_read_budget_bytes, 1536 * 1024);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("Legacy Static JS 탐지 시 client_index.json을 JS↔JSP 매핑과 함께 결정론적으로 생성한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-clientindex-"));
    try {
      /* JS 100개 이상이 back/education 아래 집중, 번들러 매니페스트 없음 = analyzer.md Step 5의 탐지 조건. */
      for (let i = 0; i < 105; i += 1) {
        write(root, `back/education/course/module${i}.js`, `function onInit${i}() {}\nfunction onSaveData${i}() { $.ajax({url: "/save"}); }\n`);
      }
      write(root, "front/course/crsInfoHandle.jsp", `<html><script src="/back/education/course/module0.js"></script>
<script src="/lib/jquery-1.11.1.min.js"></script></html>`);
      const first = buildIndex({ root, mode: "init", tier: "Standard", config: null });
      assert.ok(first.indexes.includes("client_index"), `client_index가 생성돼야 함: ${JSON.stringify(first.indexes)}`);
      const clientIndex = json(root, "client_index.json");
      assert.equal(clientIndex.type, "LegacyStaticJS");
      assert.equal(clientIndex.build_tool, null);
      assert.equal(clientIndex.js_count, 105);
      assert.ok(clientIndex.domain_structure.back?.includes("education/course"), JSON.stringify(clientIndex.domain_structure));
      const mapping = clientIndex.sample_mappings.find((item) => item.js === "back/education/course/module0.js");
      assert.ok(mapping, `module0.js 매핑이 있어야 함: ${JSON.stringify(clientIndex.sample_mappings.slice(0, 3))}`);
      assert.equal(JSON.stringify(mapping.jsps), JSON.stringify(["front/course/crsInfoHandle.jsp"]));
      assert.equal(JSON.stringify(mapping.functions), JSON.stringify(["onInit0", "onSaveData0"]));
      assert.equal(JSON.stringify(clientIndex.jquery_versions), JSON.stringify(["jquery@1.11.1"]));
      /* 판단이 필요한 서술 필드는 인덱서가 채우지 않는다 — analyzer의 _ai_patch.json 몫이다. */
      assert.equal(clientIndex.ajax_contract, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("package.json에 번들러가 있으면 Legacy Static JS로 오판하지 않는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-clientindex-bundled-"));
    try {
      write(root, "package.json", JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "^5.0.0" } }));
      for (let i = 0; i < 105; i += 1) write(root, `src/module${i}.js`, `function onInit${i}() {}\n`);
      const first = buildIndex({ root, mode: "init", tier: "Standard", config: null });
      assert.ok(!first.indexes.includes("client_index"), `번들러가 있는데도 client_index가 생성됨: ${JSON.stringify(first.indexes)}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("call_graph와 sql_usage를 조인해 data_flow.json 체인을 결정론적으로 생성한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-dataflow-"));
    try {
      write(root, "src/OrderController.java", `package com.acme;
@RequestMapping("/orders")
public class OrderController {
  @Autowired private OrderService service;
  @PostMapping("/{id}/cancel")
  public void cancel() { service.cancel(); }
}
class OrderService {
  @Autowired private OrderDao repository;
  public void cancel() { repository.remove(); }
}
class OrderDao {
  @Autowired private SqlSessionTemplate sqlSession;
  public void remove() { sqlSession.update("OrderMapper.cancel", null); }
}
`);
      write(root, "src/OrderMapper.xml", `<mapper namespace="OrderMapper">
  <update id="cancel">UPDATE ORDERS SET STATUS='CANCEL' WHERE ID=#{id}</update>
</mapper>`);
      const first = buildIndex({ root, mode: "init", tier: "Standard", config: null });
      assert.ok(first.indexes.includes("data_flow"), `data_flow가 생성돼야 함: ${JSON.stringify(first.indexes)}`);
      const dataFlow = json(root, "data_flow.json");
      assert.equal(dataFlow.chains.length, 1, JSON.stringify(dataFlow.chains));
      const chain = dataFlow.chains[0];
      assert.ok(chain.method_chain.some((id) => id.endsWith("OrderController.cancel")));
      assert.ok(chain.method_chain.some((id) => id.endsWith("OrderService.cancel")), `체인이 그래프를 순회해야 함: ${JSON.stringify(chain.method_chain)}`);
      assert.equal(JSON.stringify(chain.sql_ids), JSON.stringify(["OrderMapper.cancel"]));
      assert.equal(JSON.stringify(chain.tables_written), JSON.stringify(["ORDERS"]));
      assert.equal(JSON.stringify(chain.tables_read), JSON.stringify([]));
      assert.equal(chain.note, undefined, "의미 판단(note)은 인덱서가 채우지 않는다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("Struts command(Spring bean)로 디스패치되는 액션도 실제 서비스 클래스까지 역추적해 체인을 만든다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-dataflow-bean-"));
    try {
      /*
       * WorkerAction류 공용 디스패처 패턴 — type은 전부 같은 프레임워크 클래스라 handler로는
       * 실제 로직에 못 닿는다(2026-08-17 xu25-server 실측). command(Spring bean id)를 <bean>으로
       * 역추적해야 한다.
       */
      write(root, "src/struts-demand.xml", `<action path="/back/demand/DemandInfoAction" type="coperframe.common.struts.WorkerAction" command="DemandInfoService" name="beanForm" parameter="method">
  <forward name="list" path="/jsp/list.jsp"/>
</action>`);
      write(root, "src/application-demand.xml", `<beans>
  <bean id="DemandInfoService" class="com.acme.demand.service.DemandInfoService"/>
</beans>`);
      write(root, "src/DemandInfoService.java", `package com.acme.demand.service;
public class DemandInfoService {
  @Autowired private SqlSessionTemplate sqlSession;
  public void list() { sqlSession.selectList("DemandMapper.list", null); }
}
`);
      write(root, "src/DemandMapper.xml", `<mapper namespace="DemandMapper">
  <select id="list">SELECT * FROM DEMAND</select>
</mapper>`);
      const first = buildIndex({ root, mode: "init", tier: "Standard", config: null });
      assert.ok(first.indexes.includes("data_flow"), `data_flow가 생성돼야 함: ${JSON.stringify(first.indexes)}`);
      const chain = json(root, "data_flow.json").chains[0];
      assert.ok(chain.method_chain.some((id) => id.endsWith("DemandInfoService.list")), `bean으로 역추적된 서비스 메서드가 시드여야 함: ${JSON.stringify(chain.method_chain)}`);
      assert.equal(JSON.stringify(chain.sql_ids), JSON.stringify(["DemandMapper.list"]));
      assert.equal(JSON.stringify(chain.tables_read), JSON.stringify(["DEMAND"]));
      assert.equal(chain.confidence, "LOW", "런타임 파라미터로 메서드가 갈리는 시드는 과대추정이라 LOW여야 함");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("AI 보강으로 client_index의 서술 필드와 data_flow 체인의 note를 채울 수 있다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-narrative-"));
    try {
      for (let i = 0; i < 105; i += 1) write(root, `src/module${i}.js`, `function onInit${i}() {}\n`);
      write(root, "src/OrderController.java", `package com.acme;
@RequestMapping("/orders")
public class OrderController {
  @Autowired private OrderDao repository;
  @PostMapping("/{id}/cancel")
  public void cancel() { repository.remove(); }
}
class OrderDao {
  @Autowired private SqlSessionTemplate sqlSession;
  public void remove() { sqlSession.update("OrderMapper.cancel", null); }
}
`);
      write(root, "src/OrderMapper.xml", `<mapper namespace="OrderMapper">
  <update id="cancel">UPDATE ORDERS SET STATUS='CANCEL' WHERE ID=#{id}</update>
</mapper>`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const chainId = json(root, "data_flow.json").chains[0].id;
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [
          { op: "set_client_index_narrative", ajax_contract: "fetch 기반 REST 호출", naming_convention: { gate: "*_gate.js" }, anti_patterns: ["eval 사용"] },
          { op: "set_flow_note", id: chainId, note: "ORDERS.STATUS 갱신만 하고 감사 로그를 남기지 않음" },
        ],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 2, JSON.stringify(result));
      assert.equal(result.rejected, 0);
      const clientIndex = json(root, "client_index.json");
      assert.equal(clientIndex.ajax_contract, "fetch 기반 REST 호출");
      assert.equal(JSON.stringify(clientIndex.naming_convention), JSON.stringify({ gate: "*_gate.js" }));
      assert.equal(JSON.stringify(clientIndex.anti_patterns), JSON.stringify(["eval 사용"]));
      /* 구조 필드는 이 오퍼레이션으로 건드릴 수 없다 — 여전히 인덱서 값 그대로. */
      assert.equal(clientIndex.js_count, 105);
      assert.equal(json(root, "data_flow.json").chains[0].note, "ORDERS.STATUS 갱신만 하고 감사 로그를 남기지 않음");
      buildIndex({ root, mode: "incremental", tier: "Standard", config: null });
      const rebuilt = json(root, "client_index.json");
      assert.equal(rebuilt.ajax_contract, clientIndex.ajax_contract);
      assert.equal(JSON.stringify(rebuilt.naming_convention), JSON.stringify(clientIndex.naming_convention));
      assert.equal(JSON.stringify(rebuilt.anti_patterns), JSON.stringify(clientIndex.anti_patterns));
      assert.equal(rebuilt.js_count, 105);
      assert.equal(json(root, "data_flow.json").chains[0].note, "ORDERS.STATUS 갱신만 하고 감사 로그를 남기지 않음");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("이번 회차에 조건을 못 채워도 기존 analyzer-작성 client_index/data_flow는 지우지 않는다 (하위호환)", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-preserve-legacy-"));
    try {
      /* JS가 100개 미만 = 이번 인덱서 실행은 client_index/data_flow를 만들지 않는 조건. */
      write(root, "src/Empty.java", `package com.acme;\npublic class Empty {}\n`);
      const legacyMeta = { generated_at: "2026-01-01T00:00:00+09:00", generator: "analyzer", version: "legacy" };
      write(root, "_workspace/index/client_index.json", JSON.stringify({ _meta: legacyMeta, type: "LegacyStaticJS", js_count: 3 }));
      write(root, "_workspace/index/data_flow.json", JSON.stringify({ _meta: legacyMeta, chains: [] }));
      const result = buildIndex({ root, mode: "incremental", tier: "Standard", config: null });
      assert.ok(!result.indexes.includes("client_index"), "이번 회차엔 조건 미충족이라 만들지 않아야 함");
      assert.equal(json(root, "client_index.json")._meta.generator, "analyzer", "analyzer가 쓴 기존 파일이 보존돼야 함");
      assert.equal(json(root, "data_flow.json")._meta.generator, "analyzer", "analyzer가 쓴 기존 파일이 보존돼야 함");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("존재하지 않는 client_index/data_flow에 서술 보강을 시도하면 거부된다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-narrative-reject-"));
    try {
      write(root, "src/Empty.java", `package com.acme;\npublic class Empty {}\n`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      write(root, "_workspace/index/_ai_patch.json", JSON.stringify({
        version: 1,
        operations: [
          { op: "set_client_index_narrative", ajax_contract: "설명" },
          { op: "set_flow_note", id: "dataflow:nothing", note: "설명" },
        ],
      }));
      const result = applyAiPatch(root, "_workspace/index/_ai_patch.json");
      assert.equal(result.applied, 0);
      assert.equal(result.rejected, 2);
      assert.equal(result.rejected_reasons.no_client_index, 1, JSON.stringify(result));
      assert.equal(result.rejected_reasons.no_data_flow, 1, JSON.stringify(result));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("여러 줄짜리 메서드 본문의 SQL·외부 통신 사용처는 다음 메서드가 아니라 감싸는 메서드다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-enclosing-"));
    try {
      write(root, "src/OrderDao.java", `package com.acme;
public class OrderDao {
  private SqlSessionTemplate sqlSession;
  public List list(Map param) {
    param.put("x", 1);
    return sqlSession.selectList("OrderMapper.list", param);
  }
  public void cancel(long id) {
    String queryId = "ORDER_CANCEL_U01";
    sqlSession.update(queryId, id);
  }
  public void notifyErp(long id) {
    log.info("send");
    WebClient.create("http://erp/api").post();
  }
  @KafkaListener(topics = "orders")
  public void onMessage(String body) {
    log.info(body);
  }
  public void other() {}
}
`);
      write(root, "src/OrderMapper.xml", `<mapper namespace="OrderMapper">
  <select id="list">SELECT * FROM ORDERS</select>
</mapper>
<queries><query><id>ORDER_CANCEL_U01</id><value>UPDATE ORDERS SET STATUS='C' WHERE ID=?</value></query></queries>
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const usages = json(root, "sql_usage.json").usages.filter((item) => item.file === "src/OrderDao.java");
      assert.equal(usages.find((item) => item.sql_id === "OrderMapper.list")?.method, "com.acme.OrderDao.list", JSON.stringify(usages));
      assert.equal(usages.find((item) => item.sql_id === "ORDER_CANCEL_U01")?.method, "com.acme.OrderDao.cancel", JSON.stringify(usages));
      const io = json(root, "external_io.json").communications;
      assert.ok(io.some((item) => item.line === 14 && item.method === "com.acme.OrderDao.notifyErp"), `본문 안 HTTP 호출: ${JSON.stringify(io)}`);
      assert.ok(io.some((item) => item.type === "kafka_consumer" && item.method === "com.acme.OrderDao.onMessage"), `메서드 위 애너테이션: ${JSON.stringify(io)}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 실측(eduLms): <query><value>{CALL PR_X(?)}</value></query> 70건이 문장 모양 검사에 걸리지 않아
   * sql·call_graph 어디에도 없었다. 프로시저 본체가 DB 에만 있으면 호출 엣지도 조용히 버려졌다.
   */
  register("쿼리 컨테이너의 프로시저 호출을 sql 에 call 로 남기고, 본체 없는 프로시저로 가는 엣지를 잇는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-call-"));
    try {
      write(root, "WEB-INF/config/query/q-ora.xml", `<queries>
<query>
  <id>COS_APPLY_PROC_I01</id>
  <value><![CDATA[
    {CALL PR_LS_APPLY_FRONT_PROC(?, ?, ?)}
  ]]></value>
</query>
<query><id>COS_LIST_S01</id><value>SELECT * FROM TB_LS_CRS</value></query>
</queries>
`);
      write(root, "src/app/ApplyService.java", `package app;
public class ApplyService {
  public void doApply() {
    String queryId = "COS_APPLY_PROC_I01";
    dao.execute(queryId);
  }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const sql = json(root, "sql_usage.json");
      const call = sql.sqls.find((item) => item.id === "COS_APPLY_PROC_I01");
      assert.equal(call?.type, "call", JSON.stringify(sql.sqls));
      assert.equal(call?.procedure, "PR_LS_APPLY_FRONT_PROC");
      assert.ok(sql.usages.some((item) => item.sql_id === "COS_APPLY_PROC_I01" && item.method === "app.ApplyService.doApply"), "사용처를 잃었다");
      const graph = json(root, "call_graph.json");
      const node = graph.nodes.find((item) => item.id === "db:PR_LS_APPLY_FRONT_PROC");
      assert.equal(node?.type, "db_procedure", JSON.stringify(graph.nodes.map((n) => n.id)));
      assert.equal(node?.source, "external");
      assert.ok(graph.edges.some((item) => item.from === "app.ApplyService.doApply" && item.to === "db:PR_LS_APPLY_FRONT_PROC"), JSON.stringify(graph.edges));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 스택마다 업무명이 적히는 자리가 다르다. 실제 샘플이 없어 각 스택의 표준 형식으로 고정한다 —
   * 현장 변형(회사별 머리말 양식 등)은 실제 소스를 받으면 이 시험에 더한다.
   */
  register("업무 용어 수집은 스택별 정의 자리를 제목·설명으로 잡는다 (C#·WinForms·resx·ASP·ASP.NET·Razor·Python·Nexacro·Swagger)", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-terms-"));
    try {
      write(root, "Svc/ApplyService.cs", `// 프로그램명 : 수강신청 서비스 모듈
using System;
namespace Edu {
  /// <summary>
  /// 수강신청 처리
  /// </summary>
  public class ApplyService {
    /// <summary>수강신청 저장</summary>
    public void Save() {}
    [Display(Name = "신청일자")]
    public DateTime ApplyDate { get; set; }
  }
}
`);
      write(root, "Forms/FrmApply.Designer.cs", `namespace Edu {
  partial class FrmApply {
    private void InitializeComponent() {
      this.lblName.Text = "신청자명";
      this.Text = "수강신청 등록";
    }
  }
}
`);
      write(root, "Forms/FrmApply.resx", `<root><data name="$this.Text" xml:space="preserve"><value>수강신청 등록</value></data><data name="lblMemo.Text"><value>비고란</value></data></root>
`);
      write(root, "web/apply.asp", `<%
' 프로그램명 : 수강신청 목록
Dim rs
%>
<html><body><h2>수강신청 목록</h2></body></html>
`);
      write(root, "web/Apply.aspx", `<%@ Page Title="수강신청 조회" Language="C#" %>
<asp:Label ID="lblTerm" runat="server" Text="신청기간" />
`);
      write(root, "Views/Apply/Index.cshtml", `@{ ViewData["Title"] = "수강신청 현황"; }
<h3>목록</h3>
`);
      write(root, "app/apply.py", `"""수강신청 모듈"""
class ApplyView:
    """수강신청 화면"""
    def post(self):
        """수강신청 저장"""
        pass
name = models.CharField(verbose_name="신청자 이름")
`);
      write(root, "nx/MA00001.xfdl", `<FDL version="2.0"><Form id="MA00001" titletext="수강신청 관리"><Layouts><Layout><Static id="st1" text="신청번호"/></Layout></Layouts></Form></FDL>
`);
      write(root, "src/app/ApplyController.java", `package app;
@Tag(name = "수강신청 API")
public class ApplyController {
  @Operation(summary = "수강신청 등록")
  public void create() {}
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const entries = json(root, "glossary.json").entries;
      const has = (file, kind, term) => assert.ok(entries.some((e) => e.file === file && e.kind === kind && e.term === term), `${file} ${kind} '${term}' 없음: ${JSON.stringify(entries.filter((e) => e.file === file))}`);
      has("Svc/ApplyService.cs", "header", "수강신청 서비스 모듈");
      has("Svc/ApplyService.cs", "class_doc", "수강신청 처리");
      has("Svc/ApplyService.cs", "method_doc", "수강신청 저장");
      has("Svc/ApplyService.cs", "label", "신청일자");
      has("Forms/FrmApply.Designer.cs", "title", "수강신청 등록");
      has("Forms/FrmApply.Designer.cs", "label", "신청자명");
      has("Forms/FrmApply.resx", "title", "수강신청 등록");
      has("Forms/FrmApply.resx", "label", "비고란");
      has("web/apply.asp", "header", "수강신청 목록");
      has("web/Apply.aspx", "title", "수강신청 조회");
      has("web/Apply.aspx", "label", "신청기간");
      has("Views/Apply/Index.cshtml", "title", "수강신청 현황");
      has("app/apply.py", "header", "수강신청 모듈");
      has("app/apply.py", "class_doc", "수강신청 화면");
      has("app/apply.py", "method_doc", "수강신청 저장");
      has("app/apply.py", "label", "신청자 이름");
      has("nx/MA00001.xfdl", "title", "수강신청 관리");
      has("nx/MA00001.xfdl", "label", "신청번호");
      has("src/app/ApplyController.java", "desc", "수강신청 API");
      has("src/app/ApplyController.java", "desc", "수강신청 등록");
      const classDoc = entries.find((e) => e.file === "Svc/ApplyService.cs" && e.kind === "class_doc");
      assert.ok(classDoc?.symbol?.endsWith("ApplyService"), `C# 클래스 설명의 주인: ${classDoc?.symbol}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 그리드 열 ↔ DB 컬럼, XtraReports 보고서. 실제 샘플이 없어 각 라이브러리의 표준 형식으로 고정한다.
   * 이것이 없으면 "APPL_DT 를 바꾸면 어느 화면이 영향받나"가 SQL 에서 멈춘다.
   */
  register("그리드 열 정의(DevExpress·WinForms·ASP.NET·IBSheet·AUIGrid·RealGrid·SBGrid·Nexacro·VB)와 XtraReports 를 컬럼·SQL 로 잇는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-grid-"));
    try {
      write(root, "Forms/FrmApply.Designer.cs", `partial class FrmApply {
  private void InitializeComponent() {
    this.colApplDt.FieldName = "APPL_DT";
    this.colApplDt.Caption = "신청일자";
    this.dgvCol1.DataPropertyName = "USER_NM";
    this.dgvCol1.HeaderText = "성명";
  }
}
`);
      write(root, "Forms/FrmOld.Designer.vb", `Partial Class FrmOld
  Private Sub InitializeComponent()
    Me.Text = "수강 이력"
    Me.colSeq.FieldName = "APPL_SEQ"
    Me.colSeq.Caption = "신청순번"
  End Sub
End Class
`);
      write(root, "web/Apply.aspx", `<%@ Page Title="수강신청 조회" %>
<dx:ASPxGridView ID="grid" runat="server"><Columns>
  <dx:GridViewDataTextColumn FieldName="APPL_DT" Caption="신청일자" />
</Columns></dx:ASPxGridView>
<asp:BoundField DataField="USER_NM" HeaderText="성명" />
`);
      write(root, "web/js/ibsheet.js", `var cols = [
  {Header:"신청일자", Type:"Date", SaveName:"APPL_DT", Width:80},
  {Header:"상태|상태", Type:"Combo", SaveName:"STAT_CD"}
];
var option = { name: "notAGridColumn" };
`);
      write(root, "web/js/auigrid.js", `var columnLayout = [{ dataField: "APPL_DT", headerText: "신청일자" }];
`);
      write(root, "web/js/realgrid.js", `grid.setColumns([
  { name: "applDt", fieldName: "applDt", header: { text: "신청일자" } },
  { header: { text: "승인여부" }, name: "aprvYn", fieldName: "aprvYn" }
]);
`);
      write(root, "web/js/sbgrid.js", `SBGridProperties.columns = [ {caption: ["신청일자"], ref: "APPL_DT", type: "output"} ];
`);
      write(root, "nx/MA00001.xfdl", `<FDL><Form id="MA00001" titletext="수강신청 관리"><Layouts><Layout><Grid id="grd"><Formats><Format id="default">
<Band id="head"><Cell col="0" text="신청일자"/><Cell col="1" text="성명"/></Band>
<Band id="body"><Cell col="0" text="bind:APPL_DT"/><Cell col="1" text="bind:USER_NM"/></Band>
</Format></Formats></Grid></Layout></Layouts></Form></FDL>
`);
      const source = Buffer.from(`<SqlDataSource Name="sqlDataSource1"><Query Type="CustomSqlQuery" Name="Apply"><Sql>SELECT APPL_DT, USER_NM FROM TB_APPL WHERE STAT_CD = 'A'</Sql></Query><Query Type="SelectQuery" Name="Users"><Tables><Table Name="TB_USER" /></Tables></Query><Query Type="StoredProcQuery" Name="Close"><ProcName>PR_APPL_CLOSE</ProcName></Query></SqlDataSource>`).toString("base64");
      write(root, "Reports/RptApply.repx", `<?xml version="1.0" encoding="utf-8"?>
<XtraReportsLayoutSerializer SerializerVersion="22.1" Ref="1" ControlType="DevExpress.XtraReports.UI.XtraReport" Name="RptApply" DisplayName="수강신청 현황 보고서">
  <Bands><Item1 Ref="2" ControlType="DetailBand"><Controls>
    <Item1 Ref="3" ControlType="XRLabel" Text="신청일자" />
    <Item2 Ref="4" ControlType="XRLabel"><ExpressionBindings><Item1 Ref="5" EventName="BeforePrint" PropertyName="Text" Expression="[APPL_DT]" /></ExpressionBindings></Item2>
  </Controls></Item1></Bands>
  <ComponentStorage><Item1 Ref="0" ObjectType="DevExpress.DataAccess.Sql.SqlDataSource,DevExpress.DataAccess" Name="sqlDataSource1" Base64="${source}" /></ComponentStorage>
</XtraReportsLayoutSerializer>
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const columns = json(root, "ui_columns.json").columns;
      const col = (file, field, header, lib) => assert.ok(columns.some((c) => c.file === file && c.field === field && (header === undefined || c.header === header) && c.lib === lib), `${file} ${field}/${header}/${lib} 없음: ${JSON.stringify(columns.filter((c) => c.file === file))}`);
      col("Forms/FrmApply.Designer.cs", "APPL_DT", "신청일자", "devexpress");
      col("Forms/FrmApply.Designer.cs", "USER_NM", "성명", "winforms");
      col("Forms/FrmOld.Designer.vb", "APPL_SEQ", "신청순번", "devexpress");
      col("web/Apply.aspx", "APPL_DT", "신청일자", "devexpress");
      col("web/Apply.aspx", "USER_NM", "성명", "aspnet");
      col("web/js/ibsheet.js", "APPL_DT", "신청일자", "ibsheet");
      col("web/js/auigrid.js", "APPL_DT", "신청일자", "auigrid");
      col("web/js/realgrid.js", "applDt", "신청일자", "realgrid");
      col("web/js/realgrid.js", "aprvYn", "승인여부", "realgrid");
      col("web/js/sbgrid.js", "APPL_DT", "신청일자", "sbgrid");
      col("nx/MA00001.xfdl", "APPL_DT", "신청일자", "nexacro");
      col("nx/MA00001.xfdl", "USER_NM", "성명", "nexacro");
      col("Reports/RptApply.repx", "APPL_DT", undefined, "xtrareports");
      assert.ok(!columns.some((c) => c.field === "notAGridColumn"), "머리 없는 name: 을 그리드 열로 잡았다");

      const sqls = json(root, "sql_usage.json").sqls.filter((s) => s.file === "Reports/RptApply.repx");
      assert.ok(sqls.some((s) => s.id === "RptApply.Apply" && s.tables.includes("TB_APPL")), `보고서 CustomSqlQuery: ${JSON.stringify(sqls)}`);
      assert.ok(sqls.some((s) => s.id === "RptApply.Users" && s.tables.includes("TB_USER")), "보고서 SelectQuery");
      assert.ok(sqls.some((s) => s.type === "call" && s.procedure === "PR_APPL_CLOSE"), "보고서 StoredProcQuery");

      const terms = json(root, "glossary.json").entries;
      assert.ok(terms.some((e) => e.file === "Reports/RptApply.repx" && e.kind === "title" && e.term === "수강신청 현황 보고서"), "보고서 이름을 제목으로");
      assert.ok(terms.some((e) => e.file === "web/js/ibsheet.js" && e.kind === "label" && e.term === "신청일자" && e.symbol === "APPL_DT"), "그리드 머리를 라벨 용어로");
      assert.ok(terms.some((e) => e.file === "Forms/FrmOld.Designer.vb" && e.kind === "title" && e.term === "수강 이력"), "VB 디자이너 창 제목");

      const impact = COMMANDS.column({ root, name: "APPL_DT", limit: 50 });
      const screenFiles = new Set(impact.screens.items.map((s) => s.file));
      for (const file of ["Forms/FrmApply.Designer.cs", "web/Apply.aspx", "web/js/ibsheet.js", "web/js/auigrid.js", "web/js/sbgrid.js", "nx/MA00001.xfdl", "Reports/RptApply.repx", "web/js/realgrid.js"]) {
        assert.ok(screenFiles.has(file), `APPL_DT 를 보여 주는 화면에서 ${file} 이 빠졌다: ${[...screenFiles]}`);
      }
      assert.equal(impact.screens.items.find((s) => s.file === "web/js/realgrid.js")?.match, "normalized", "applDt 는 밑줄·대소문자를 빼고 맞춘 것이다");
      assert.ok(impact.sql_mentions.items.some((s) => s.id === "RptApply.Apply"), "컬럼이 보이는 SQL");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /* 실측: "인덱스갱신해줘" 뒤에 Standard 로 만든 하네스의 인덱스가 Auto 재산정으로 Full 이 됐다. */
  register("갱신(incremental)은 Tier 를 지정하지 않으면 기존 Tier 를 유지한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-tier-"));
    try {
      write(root, "src/A.java", "package a;\npublic class A {\n  public void run() {}\n}\n");
      buildIndex({ root, mode: "init", tier: "Full", config: null });
      assert.equal(json(root, "_meta.json").tier, "Full");
      buildIndex({ root, mode: "incremental", tier: "Auto", config: null });
      assert.equal(json(root, "_meta.json").tier, "Full", "갱신이 사용자가 고른 Tier 를 바꿨다");
      buildIndex({ root, mode: "incremental", tier: "Standard", config: null });
      assert.equal(json(root, "_meta.json").tier, "Standard", "명시한 Tier 를 무시했다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("Java 호출 해석: 지역 변수 타입·외부 인터페이스 구현·정적 호출·생성자·상속 메서드", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-resolve-"));
    try {
      write(root, "src/m/UserSession.java", "package m;\npublic class UserSession implements User {\n  public String getLoginId() { return \"\"; }\n  public long getUserNo() { return 0; }\n}\n");
      write(root, "src/m/StudySession.java", "package m;\npublic class StudySession {\n  public long getUserNo() { return 0; }\n}\n");
      write(root, "src/u/Pager.java", "package u;\npublic class Pager {\n  public static int calBetweenRow(int a) { return a; }\n}\n");
      write(root, "src/u/FrontPager.java", "package u;\npublic class FrontPager {\n  public static int calBetweenRow(int a) { return a; }\n}\n");
      write(root, "src/u/StringSplit.java", "package u;\npublic class StringSplit {\n  public boolean hasMoreTokens() { return false; }\n}\n");
      write(root, "src/u/ExcelRead.java", "package u;\npublic class ExcelRead {\n  public List read() { return null; }\n}\n");
      write(root, "src/u/ExcelReader.java", "package u;\npublic class ExcelReader {\n  public List read() { return null; }\n}\n");
      write(root, "src/ex/QueryUpdateException.java", "package ex;\npublic class QueryUpdateException extends RuntimeException {\n  public QueryUpdateException(String m) { super(m); }\n}\n");
      write(root, "src/base/DataAccesser.java", "package base;\npublic class DataAccesser {\n  protected Object getLogger() { return null; }\n}\n");
      write(root, "src/web/AjaxController.java", "package web;\npublic class AjaxController {\n  protected Object getLogger() { return null; }\n}\n");
      write(root, "src/svc/BoardService.java", `package svc;
public class BoardService extends DataAccesser {
  private StudySession session;
  public void doList(Param param) {
    User user = param.getUser();
    String id = user.getLoginId();
    UserSession session = (UserSession) param.getSession();
    long no = session.getUserNo();
    int row = Pager.calBetweenRow(1);
    StringTokenizer tok = new StringTokenizer("a,b", ",");
    while (tok.hasMoreTokens()) { tok.nextToken(); }
    getLogger();
    if (row > 0) {
      ExcelReader excel = new ExcelReader();
      excel.read();
    } else {
      ExcelRead excel = new ExcelRead();
      excel.read();
    }
    throw new QueryUpdateException("x");
  }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const edges = json(root, "call_graph.json").edges.filter((item) => item.type === "call" && item.from === "svc.BoardService.doList");
      const to = (id) => edges.some((item) => item.to === id);
      assert.ok(to("m.UserSession.getLoginId"), `외부 jar 인터페이스 User → 구현 UserSession: ${JSON.stringify(edges)}`);
      assert.ok(to("m.UserSession.getUserNo") && !to("m.StudySession.getUserNo"), "지역 변수가 같은 이름의 필드를 가린다");
      assert.ok(to("u.Pager.calBetweenRow") && !to("u.FrontPager.calBetweenRow"), "정적 호출은 클래스 이름 정확 일치");
      assert.ok(!to("u.StringSplit.hasMoreTokens"), "JDK StringTokenizer 지역 변수를 우리 클래스로 잇지 않는다");
      assert.ok(to("base.DataAccesser.getLogger") && !to("web.AjaxController.getLogger"), "한정자 없는 호출은 부모 클래스 메서드");
      assert.ok(to("u.ExcelReader.read") && to("u.ExcelRead.read"), "블록마다 다른 타입의 같은 변수 이름은 가장 가까운 선언");
      assert.ok(to("ex.QueryUpdateException.QueryUpdateException"), "new X(...)는 생성자");
      assert.equal(json(root, "_meta.json").unresolved_count, 0, readFileSync(join(root, "_workspace", "index", "_unresolved.jsonl"), "utf8"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("JSP 화면 스크립트: 인라인 함수·javascript: 이벤트·인클루드 범위·다른 화면 함수 배제", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-jsp-script-"));
    try {
      write(root, "web/WEB-INF/jsp/common/incScript.jspf", "<script>\nfunction fnCommon() { alert(\"c\"); }\n</script>\n");
      write(root, "web/WEB-INF/jsp/order/list.jsp", `<%@ include file="/WEB-INF/jsp/common/incScript.jspf" %>
<a href="#" onclick="javascript:fnSave();">저장</a>
<input type="button" onclick="return fnCheck()"/>
<button onclick="self.close()">닫기</button>
<a onclick="fnCommon()">공통</a>
<script src="/js/common.js"></script>
<script>
function fnSave() {
  <% if (admin) { %> fnCheck(); <% } %>
  fnCommon();
  alert("saved");
}
function fnCheck() { return true; }
</script>
`);
      write(root, "web/WEB-INF/jsp/other/override.jsp", "<script>\nfunction alert(m) { console.log(m); }\nfunction fnCheck() { return false; }\n</script>\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const graph = json(root, "call_graph.json");
      const list = "web.WEB-INF.jsp.order.list";
      const common = "web.WEB-INF.jsp.common.incScript.fnCommon";
      const triggerTargets = graph.edges.filter((item) => item.type === "markup_event").map((item) => item.to).sort().join(",");
      assert.equal(triggerTargets, [common, `${list}.fnCheck`, `${list}.fnSave`].sort().join(","), JSON.stringify(graph.edges));
      const calls = graph.edges.filter((item) => item.type === "call" && item.from === `${list}.fnSave`).map((item) => item.to).sort().join(",");
      assert.equal(calls, [common, `${list}.fnCheck`].sort().join(","), "스크립틀릿 중괄호를 넘어 같은 화면·인클루드 함수로 잇고, 다른 화면의 alert·fnCheck로 잇지 않는다");
      const unresolved = readFileSync(join(root, "_workspace", "index", "_unresolved.jsonl"), "utf8");
      assert.ok(!/"handler_name":"(?:javascript|return|self)"/.test(unresolved), unresolved);
      assert.equal(json(root, "_meta.json").adapter_coverage.extensions.find((item) => item.extension === ".jspf")?.files, 1, ".jspf를 인덱싱한다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("pair_config로 이은 짝 저장소의 JS 함수를 화면 이벤트·호출 후보로 쓰고, JS_PATH 설정으로 실린 사본을 고른다", () => {
    const server = mkdtempSync(join(tmpdir(), "ax-pair-server-"));
    const client = mkdtempSync(join(tmpdir(), "ax-pair-client-"));
    try {
      write(client, "html/script/js/forms.js", "function Forms() { return {}; }\n");
      write(client, "mobile/script/js/forms.js", "function Forms() { return {}; }\n");
      write(client, "html/script/js/back/argil_info.js", "function onViewPage(id) { location.href = '/view?id=' + id; }\n");
      write(client, "html/script/js/unused.js", "function neverCalled() {}\n");
      write(client, "html/script/js/back/argil_api.js", "function loadList() { return fetch(\"/argil/list.do\", { method: \"POST\" }); }\n");
      buildIndex({ root: client, mode: "init", tier: "Standard", config: null });

      write(server, "WEB-INF/config/setting.properties", "#BACK_JS_PATH=/old/js/\nBACK_JS_PATH=/html/script/js/\nTITLE=교육\n");
      write(server, "WEB-INF/jsp/back/include/incInit.jspf", "<%\n  String CONTEXT_PATH = request.getContextPath();\n  String JS_PATH = CONTEXT_PATH + conf.getString(\"BACK_JS_PATH\");\n%>\n");
      write(server, "WEB-INF/jsp/back/argil/list.jsp", `<%@ include file="/WEB-INF/jsp/back/include/incInit.jspf" %>
<script src="<%= JS_PATH %>forms.js"></script>
<script src="<%= JS_PATH %>back/argil_info.js"></script>
<a href="#none" onclick="onViewPage('1');">보기</a>
<script>
function fnInit() { var f = new Forms(); }
</script>
`);
      buildIndex({ root: server, mode: "init", tier: "Standard", config: null });
      const unpaired = readFileSync(join(server, "_workspace", "index", "_unresolved.jsonl"), "utf8");
      assert.ok(/"handler_name":"onViewPage"/.test(unpaired), "페어가 없으면 짝 저장소 함수는 대상 미발견이다");

      write(server, "_workspace/pair_config.md", `# Pair Configuration\n\nproject_type: backend\npartner_type: frontend\npartner_root: ${client}\npartner_api_contract: ${join(client, "_workspace", "index", "api_contract.json")}\n`);
      buildIndex({ root: server, mode: "init", tier: "Standard", config: null });
      const label = client.split(/[\\/]/).at(-1);
      const graph = json(server, "call_graph.json");
      assert.ok(graph.edges.some((item) => item.type === "markup_event" && item.to === `ext:${label}:html.script.js.back.argil_info.onViewPage`), JSON.stringify(graph.edges));
      assert.ok(graph.edges.some((item) => item.type === "call" && item.from.endsWith(".list.fnInit") && item.to === `ext:${label}:html.script.js.forms.Forms`), "JS_PATH=/html/script/js/로 html 사본을 고른다");
      const external = graph.nodes.filter((item) => item.source === "external").map((item) => item.id).sort();
      assert.equal(external.join(","), [`ext:${label}:html.script.js.back.argil_info.onViewPage`, `ext:${label}:html.script.js.forms.Forms`].sort().join(","), "이어진 짝 노드만 남긴다(mobile 사본·neverCalled 없음)");
      const ids = new Set(graph.nodes.map((item) => item.id));
      assert.ok(graph.edges.every((item) => ids.has(item.from) && ids.has(item.to)), "끊어진 엣지가 없다");
      /*
       * 짝 저장소에서 옮겨 실은 호출부는 그 저장소 기준 경로다. 실측: api-bridge 가 이것을
       * 이 저장소에서 찾다가 "consumers 94% 오염"으로 오판했다. 파일은 external_repo_path 에 있다.
       */
      const contract = json(server, "api_contract.json");
      const foreign = contract.consumers.filter((item) => item.source === "external");
      assert.ok(foreign.length > 0, "짝 저장소 호출부가 실리지 않았다");
      assert.ok(foreign.every((item) => item.external_repo_path === client && existsSync(join(client, item.file))), JSON.stringify(foreign));
    } finally {
      rmSync(server, { recursive: true, force: true });
      rmSync(client, { recursive: true, force: true });
    }
  });

  register("Pro*C 배치의 C 함수·호출·EXEC SQL 정적 SQL과 PL/SQL 프로시저 호출을 인덱싱한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-proc-"));
    try {
      write(root, "db/pkg_order.pkb", `CREATE OR REPLACE PACKAGE BODY pkg_order AS
  PROCEDURE save_order(p_id IN NUMBER) IS
  BEGIN
    NULL;
  END save_order;
END pkg_order;
/
`);
      write(root, "db/proc_audit.prc", "CREATE OR REPLACE PROCEDURE proc_audit IS\nBEGIN\n  NULL;\nEND;\n/\n");
      write(root, "batch/order_close.pc", `#include <stdio.h>
EXEC SQL INCLUDE SQLCA;

EXEC SQL BEGIN DECLARE SECTION;
  char v_status[10];
  int v_cnt;
EXEC SQL END DECLARE SECTION;

static void err_exit(const char *msg)
{
  printf("%s\\n", msg);
  EXEC SQL ROLLBACK WORK RELEASE;
  exit(1);
}

int
close_orders(int p_day)
{
  EXEC SQL SELECT COUNT(*) INTO :v_cnt FROM orders WHERE close_day = :p_day;
  if (v_cnt > 0) {
    EXEC SQL UPDATE orders SET status = 'CLOSED' WHERE close_day = :p_day;
  }
  EXEC SQL DECLARE c_hist CURSOR FOR SELECT h.id FROM order_hist h JOIN orders o ON h.order_id = o.id;
  EXEC SQL EXECUTE
    BEGIN pkg_order.save_order(:v_cnt); END;
  END-EXEC;
  EXEC SQL CALL proc_audit();
  if (sqlca.sqlcode < 0) err_exit("close failed");
  return v_cnt;
}

int main(int argc, char **argv)
{
  EXEC SQL CONNECT :uid;
  close_orders(atoi(argv[1]));
  EXEC SQL COMMIT WORK RELEASE;
  return 0;
}
`);
      write(root, "batch/other.pc", `static void err_exit(const char *msg) { exit(2); }
int main(void) { err_exit("x"); return 0; }
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const graph = json(root, "call_graph.json");
      const nodeIds = graph.nodes.map((item) => item.id);
      for (const id of ["batch.order_close.close_orders", "batch.order_close.err_exit", "batch.order_close.main", "batch.other.err_exit", "batch.other.main"]) {
        assert.ok(nodeIds.includes(id), `${id}: ${JSON.stringify(nodeIds)}`);
      }
      assert.ok(!nodeIds.some((id) => /\.(?:if|printf|NVL)$/.test(id)), "키워드·라이브러리 호출·SQL 함수는 함수가 아니다");
      const hasEdge = (from, to) => graph.edges.some((item) => item.type === "call" && item.from === from && item.to === to);
      assert.ok(hasEdge("batch.order_close.main", "batch.order_close.close_orders"), JSON.stringify(graph.edges));
      assert.ok(hasEdge("batch.order_close.close_orders", "batch.order_close.err_exit"), "같은 파일의 static 함수로 해석한다");
      assert.ok(hasEdge("batch.other.main", "batch.other.err_exit"));
      assert.ok(!hasEdge("batch.order_close.close_orders", "batch.other.err_exit"), "다른 배치 파일의 동명 함수로 잇지 않는다");
      assert.ok(hasEdge("batch.order_close.close_orders", "PKG_ORDER.SAVE_ORDER"), "EXEC SQL EXECUTE BEGIN ... END-EXEC");
      assert.ok(hasEdge("batch.order_close.close_orders", "PROC_AUDIT"), "EXEC SQL CALL");
      assert.ok(graph.edges.some((item) => item.type === "process_entry" && item.to === "batch.other.main"), "배치마다 있는 main은 같은 파일의 진입점이다");
      assert.equal(json(root, "_meta.json").unresolved_count, 0, "main 진입점이 AI 판정 대기열로 가지 않는다");

      const { sqls, usages } = json(root, "sql_usage.json");
      const tables = usages.filter((item) => item.method === "batch.order_close.close_orders")
        .flatMap((item) => sqls.find((sql) => sql.id === item.sql_id)?.tables || []).map((name) => name.toLowerCase()).sort().join(",");
      assert.equal(tables, "order_hist,orders,orders,orders", JSON.stringify(sqls));
      const coverage = json(root, "_meta.json").adapter_coverage;
      assert.equal(coverage.extensions.find((item) => item.extension === ".pc")?.level, "PARTIAL");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("PowerBuilder 내보내기의 이벤트·함수·호출·임베디드 SQL·DataWindow 연결을 인덱싱한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-pb-"));
    try {
      write(root, "db/pkg_order.pkb", `CREATE OR REPLACE PACKAGE BODY pkg_order AS
  PROCEDURE save_order(p_id IN NUMBER) IS
  BEGIN
    NULL;
  END save_order;
END pkg_order;
/
`);
      write(root, "pb/w_order.srw", `$PBExportHeader$w_order.srw
forward
global type w_order from window
end type
type cb_save from commandbutton within w_order
end type
type dw_list from datawindow within w_order
end type
end forward

global type w_order from window
integer width = 3000
string title = "주문 관리"
event ue_init ( )
event ue_reset ( )
cb_save cb_save
dw_list dw_list
end type
global w_order w_order

forward prototypes
public function integer wf_save ()
end prototypes

public function integer wf_save ();long ll_id
ll_id = dw_list.GetItemNumber(1, "id")
UPDATE orders SET status = 'S' WHERE id = :ll_id USING SQLCA;
DECLARE lp_save PROCEDURE FOR pkg_order.save_order(:ll_id);
EXECUTE lp_save;
if dw_list.Update() = 1 then
	f_log("saved")
end if
return 1
end function

event open;dw_list.SetTransObject(SQLCA)
dw_list.Retrieve()
this.event ue_init()
end event

event ue_init();TriggerEvent("ue_reset")
end event

event ue_reset;
end event

on w_order.create
this.cb_save=create cb_save
end on

type cb_save from commandbutton within w_order
integer x = 100
string text = "저장"
end type

event clicked;string ls_path = "C:\\temp\\"
parent.wf_save()
SELECT COUNT(*) INTO :ll_cnt FROM order_hist WHERE id = :ll_id;
end event

type dw_list from datawindow within w_order
string dataobject = "d_order_list"
end type
`);
      write(root, "pb/d_order_list.srd", `$PBExportHeader$d_order_list.srd
release 12;
datawindow(units=0 )
table(column=(type=long updatewhereclause=yes name=id dbname="orders.id" )
 retrieve="PBSELECT( VERSION(400) TABLE(NAME=~"orders~" ) TABLE(NAME=~"customers~" ) COLUMN(NAME=~"orders.id~")) " update="orders" updatewhere=1 updatekeyinplace=no )
`);
      write(root, "pb/f_log.srf", `$PBExportHeader$f_log.srf
global type f_log from function_object
end type

forward prototypes
global subroutine f_log (string as_msg)
end prototypes

global subroutine f_log (string as_msg);INSERT INTO app_log (msg) VALUES (:as_msg);
end subroutine
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const graph = json(root, "call_graph.json");
      const typeOf = (id) => graph.nodes.find((item) => item.id === id)?.type;
      assert.equal(typeOf("w_order.wf_save"), "method", JSON.stringify(graph.nodes.map((item) => item.id)));
      assert.equal(typeOf("w_order.open"), "pb_event");
      assert.equal(typeOf("w_order.cb_save.clicked"), "pb_event");
      assert.equal(typeOf("f_log.f_log"), "method");
      const hasEdge = (from, to) => graph.edges.some((item) => item.type === "call" && item.from === from && item.to === to);
      assert.ok(hasEdge("w_order.cb_save.clicked", "w_order.wf_save"), `parent.wf_save(): ${JSON.stringify(graph.edges)}`);
      assert.ok(hasEdge("w_order.wf_save", "f_log.f_log"), "전역 함수");
      assert.ok(hasEdge("w_order.wf_save", "PKG_ORDER.SAVE_ORDER"), "DECLARE PROCEDURE FOR");
      assert.ok(hasEdge("w_order.open", "w_order.ue_init"), "this.event ue_init()");
      assert.ok(hasEdge("w_order.ue_init", "w_order.ue_reset"), "TriggerEvent(\"ue_reset\")");

      const { sqls, usages } = json(root, "sql_usage.json");
      assert.equal(sqls.find((item) => item.id === "d_order_list")?.tables.join(","), "orders,customers", JSON.stringify(sqls));
      const usedBy = (method) => usages.filter((item) => item.method === method)
        .flatMap((item) => (sqls.find((sql) => sql.id === item.sql_id)?.tables || []).map((table) => `${item.sql_id.includes(":update") ? "dw-update" : sqls.find((sql) => sql.id === item.sql_id)?.type}:${table.toLowerCase()}`)).sort().join(",");
      assert.equal(usedBy("w_order.open"), "select:customers,select:orders", "dw_list.Retrieve() → dataobject d_order_list");
      assert.equal(usedBy("w_order.wf_save"), "dw-update:orders,update:orders", JSON.stringify(usages));
      assert.equal(usedBy("w_order.cb_save.clicked"), "select:order_hist", "경로 문자열의 \\ 뒤에서도 코드가 어긋나지 않고, INTO 호스트 변수는 테이블이 아니다");
      assert.equal(usedBy("f_log.f_log"), "insert:app_log");
      /* 후보가 하나도 없으면 dead_code.json 자체를 만들지 않는다. */
      const dead = readdirSync(join(root, "_workspace", "index")).includes("dead_code.json") ? json(root, "dead_code.json").unused_methods.map((item) => item.id) : [];
      assert.ok(!dead.some((id) => id.endsWith(".open") || id.endsWith(".clicked")), `이벤트는 런타임 진입점이다: ${JSON.stringify(dead)}`);
      assert.equal(json(root, "_meta.json").adapter_coverage.extensions.find((item) => item.extension === ".srw")?.level, "PARTIAL");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("필드·생성자로 주입된 클라이언트의 호출 줄을 외부 통신으로 잡고 선언 줄은 뺀다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-io-client-"));
    try {
      write(root, "src/ErpClient.java", `package com.acme;
import org.springframework.web.client.RestTemplate;
@Service
@RequiredArgsConstructor
public class ErpClient {
  private final RestTemplate restTemplate;
  private final KafkaTemplate<String, Map<String, Object>> kafka;
  public String send(long id) {
    log.info("send");
    return restTemplate.postForObject("http://erp/api/orders", id, String.class);
  }
  public void publish(Object evt) {
    kafka.send("order-events", evt);
  }
}
`);
      write(root, "src/PayClient.cs", `public class PayClient {
  private readonly HttpClient _http;
  public async Task<string> Pay(int id) {
    var res = await _http.GetAsync("https://pg/pay");
    return "ok";
  }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const io = json(root, "external_io.json").communications;
      const at = (file, line) => io.filter((item) => item.file === file && item.line === line);
      assert.equal(at("src/ErpClient.java", 10)[0]?.method, "com.acme.ErpClient.send", JSON.stringify(io));
      assert.equal(at("src/ErpClient.java", 10)[0]?.target, "http://erp/api/orders");
      assert.equal(at("src/ErpClient.java", 13)[0]?.type, "kafka_producer");
      assert.equal(at("src/ErpClient.java", 13)[0]?.target, "order-events");
      assert.equal(at("src/PayClient.cs", 4)[0]?.method, "PayClient.Pay");
      assert.equal(at("src/PayClient.cs", 4)[0]?.target, "https://pg/pay");
      for (const [file, line] of [["src/ErpClient.java", 2], ["src/ErpClient.java", 6], ["src/ErpClient.java", 7], ["src/PayClient.cs", 2]]) {
        assert.equal(at(file, line).length, 0, `import·필드 선언 줄은 통신이 아니다: ${file}:${line} ${JSON.stringify(io)}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("iBatis sqlMap은 namespace를 붙인 id로 잇고, <procedure>는 Java→프로시저 호출 엣지가 된다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-ibatis-"));
    try {
      write(root, "db/pkg_order.pkb", `CREATE OR REPLACE PACKAGE BODY pkg_order AS
  PROCEDURE save_order(p_id IN NUMBER) IS
  BEGIN
    NULL;
  END save_order;
  FUNCTION get_status(p_id IN NUMBER) RETURN VARCHAR2 IS
  BEGIN
    RETURN 'N';
  END get_status;
END pkg_order;
/
`);
      write(root, "sqlmap/Order.xml", `<sqlMap namespace="Order">
  <select id="list" resultClass="map">SELECT * FROM ORDERS WHERE STATUS = #status#</select>
  <procedure id="saveOrder" parameterMap="p">{call PKG_ORDER.SAVE_ORDER(?)}</procedure>
  <select id="getStatus" parameterMap="p2">{? = call PKG_ORDER.GET_STATUS(?)}</select>
</sqlMap>`);
      write(root, "sqlmap/Code.xml", `<sqlMap namespace="Code">
  <select id="codeList">SELECT * FROM CODES</select>
  <select id="dupe">SELECT * FROM CODES</select>
</sqlMap>`);
      write(root, "sqlmap/Item.xml", `<sqlMap namespace="Item">
  <select id="dupe">SELECT * FROM ITEMS</select>
</sqlMap>`);
      write(root, "src/OrderDao.java", `package com.acme;
public class OrderDao extends SqlMapClientDaoSupport {
  public List list() {
    return getSqlMapClientTemplate().queryForList("Order.list", null);
  }
  public void save(Map p) {
    getSqlMapClientTemplate().update("Order.saveOrder", p);
  }
  public String status(Map p) {
    return (String) getSqlMapClientTemplate().queryForObject("Order.getStatus", p);
  }
  public List codes() {
    return getSqlMapClientTemplate().queryForList("codeList", null);
  }
  public List dupes() {
    return getSqlMapClientTemplate().queryForList("dupe", null);
  }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const { sqls, usages } = json(root, "sql_usage.json");
      assert.equal(sqls.find((item) => item.id === "Order.list")?.statement_id, "list", JSON.stringify(sqls));
      const methodOf = (sqlId) => usages.find((item) => item.sql_id === sqlId && item.file === "src/OrderDao.java")?.method;
      assert.equal(methodOf("Order.list"), "com.acme.OrderDao.list", JSON.stringify(usages));
      assert.equal(methodOf("Code.codeList"), "com.acme.OrderDao.codes", "짧은 id가 하나면 되짚는다");
      assert.equal(methodOf("dupe"), "com.acme.OrderDao.dupes", "짧은 id가 둘 이상이면 모호하므로 그대로 둔다");
      assert.ok(!sqls.some((item) => /saveOrder|getStatus/.test(item.id)), `프로시저 호출은 SQL이 아니다: ${JSON.stringify(sqls)}`);
      assert.ok(!usages.some((item) => /saveOrder|getStatus/.test(item.sql_id)), "프로시저 호출은 SQL 사용처로 두 번 세지 않는다");
      const edges = json(root, "call_graph.json").edges;
      const hasEdge = (from, to) => edges.some((item) => item.type === "call" && item.from === from && item.to === to);
      assert.ok(hasEdge("com.acme.OrderDao.save", "PKG_ORDER.SAVE_ORDER"), `<procedure> → 프로시저: ${JSON.stringify(edges)}`);
      assert.ok(hasEdge("com.acme.OrderDao.status", "PKG_ORDER.GET_STATUS"), "{? = call} → 함수");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("PL/SQL 패키지·프로시저·트리거의 심볼·호출·정적 SQL과 Java→프로시저 호출을 인덱싱한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-plsql-"));
    try {
      write(root, "db/pkg_order.pks", `CREATE OR REPLACE PACKAGE APP.PKG_ORDER AS
  PROCEDURE SAVE_ORDER(p_id IN NUMBER);
  FUNCTION GET_STATUS(p_id IN NUMBER) RETURN VARCHAR2;
END PKG_ORDER;
/
`);
      write(root, "db/pkg_order.pkb", `CREATE OR REPLACE PACKAGE BODY pkg_order AS
  PROCEDURE log_step(p_msg IN VARCHAR2);

  FUNCTION get_status(p_id IN NUMBER) RETURN VARCHAR2 IS
    v_status VARCHAR2(10);
  BEGIN
    SELECT status INTO v_status FROM orders WHERE id = p_id;
    RETURN v_status;
  END get_status;

  PROCEDURE save_order(p_id IN NUMBER) IS
    v_id NUMBER;
  BEGIN
    -- UPDATE old_orders SET x = 1;
    IF get_status(p_id) = 'NEW' THEN
      UPDATE orders SET status = 'SAVED' WHERE id = p_id;
    END IF;
    INSERT INTO order_hist (id, msg) VALUES (p_id, 'it''s saved; ok') RETURNING hist_id INTO v_id;
    DELETE order_tmp WHERE id = p_id;
    FOR r IN (SELECT o.id FROM orders o JOIN customers c ON o.cust_id = c.id) LOOP
      NULL;
    END LOOP;
    EXECUTE IMMEDIATE 'UPDATE order_stats SET cnt = cnt + 1';
    log_step('done');
    proc_audit;
  END save_order;

  PROCEDURE log_step(p_msg IN VARCHAR2) IS
  BEGIN
    INSERT INTO order_log (msg) VALUES (p_msg);
  END log_step;
END pkg_order;
/
`);
      write(root, "db/proc_audit.prc", `CREATE OR REPLACE PROCEDURE proc_audit IS
BEGIN
  INSERT INTO audit_log (ts) VALUES (SYSDATE);
END;
/
`);
      write(root, "db/trg_orders.trg", `CREATE OR REPLACE TRIGGER trg_orders_biu
BEFORE INSERT OR UPDATE ON orders
FOR EACH ROW
BEGIN
  pkg_order.log_step('trigger');
END;
/
`);
      write(root, "db/install.sql", `-- 시드 데이터는 사용처가 아니다
INSERT INTO code_table VALUES ('A', 'x');
CREATE OR REPLACE FUNCTION fn_tax(p_amt NUMBER) RETURN NUMBER AS
BEGIN
  RETURN p_amt * 0.1;
END;
/
`);
      write(root, "src/OrderDao.java", `package com.acme;
public class OrderDao {
  private SqlSessionTemplate sqlSession;
  public void save(long id) {
    CallableStatement cs = conn.prepareCall("{call PKG_ORDER.SAVE_ORDER(?)}");
    cs.execute();
  }
  public void audit() { sqlSession.update("OrderMapper.callAudit"); }
}
`);
      write(root, "src/OrderMapper.xml", `<mapper namespace="OrderMapper">
  <update id="callAudit" statementType="CALLABLE">{call proc_audit}</update>
</mapper>`);

      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const symbols = json(root, "symbols.json").symbols;
      const pkg = symbols.find((item) => item.id === "PKG_ORDER");
      assert.equal(pkg?.type, "package", JSON.stringify(symbols));
      assert.ok(pkg.methods.some((item) => item.id === "PKG_ORDER.SAVE_ORDER"), JSON.stringify(pkg));
      const trigger = symbols.find((item) => item.id === "TRG_ORDERS_BIU");
      assert.equal(trigger?.trigger_table, "ORDERS");
      assert.equal(JSON.stringify(trigger.trigger_events), JSON.stringify(["INSERT", "UPDATE"]));
      assert.equal(symbols.find((item) => item.id === "FN_TAX")?.type, "function", ".sql 안의 PL/SQL 단위");

      const graph = json(root, "call_graph.json");
      const nodeIds = graph.nodes.map((item) => item.id);
      for (const id of ["PKG_ORDER.GET_STATUS", "PKG_ORDER.SAVE_ORDER", "PKG_ORDER.LOG_STEP", "PROC_AUDIT", "FN_TAX"]) {
        assert.ok(nodeIds.includes(id), `${id} 노드: ${JSON.stringify(nodeIds)}`);
      }
      assert.equal(graph.nodes.filter((item) => item.id === "PKG_ORDER.LOG_STEP").length, 1, "전방 선언은 별도 노드가 아니다");
      const hasEdge = (from, to) => graph.edges.some((item) => item.type === "call" && item.from === from && item.to === to);
      assert.ok(hasEdge("PKG_ORDER.SAVE_ORDER", "PKG_ORDER.GET_STATUS"), `같은 패키지 호출: ${JSON.stringify(graph.edges)}`);
      assert.ok(hasEdge("PKG_ORDER.SAVE_ORDER", "PKG_ORDER.LOG_STEP"), "전방 선언된 멤버 호출");
      assert.ok(hasEdge("PKG_ORDER.SAVE_ORDER", "PROC_AUDIT"), "괄호 없는 프로시저 호출");
      assert.ok(hasEdge("TRG_ORDERS_BIU", "PKG_ORDER.LOG_STEP"), "트리거 → 패키지 호출");
      assert.ok(hasEdge("com.acme.OrderDao.save", "PKG_ORDER.SAVE_ORDER"), "JDBC prepareCall → 프로시저");
      assert.ok(hasEdge("com.acme.OrderDao.audit", "PROC_AUDIT"), "MyBatis CALLABLE 매퍼 → 프로시저");

      const { sqls, usages } = json(root, "sql_usage.json");
      const tablesOf = (method) => usages.filter((item) => item.method === method).flatMap((item) => sqls.find((sql) => sql.id === item.sql_id)?.tables || []).map((name) => name.toLowerCase()).sort().join(",");
      assert.equal(tablesOf("PKG_ORDER.GET_STATUS"), "orders", "SELECT INTO 변수는 테이블이 아니다");
      assert.equal(tablesOf("PKG_ORDER.SAVE_ORDER"), "customers,order_hist,order_stats,order_tmp,orders,orders", JSON.stringify(sqls));
      assert.equal(tablesOf("PKG_ORDER.LOG_STEP"), "order_log");
      const allTables = sqls.flatMap((item) => item.tables || []).map((name) => name.toLowerCase());
      assert.ok(!allTables.includes("old_orders"), "주석 처리된 SQL");
      assert.ok(!allTables.includes("code_table"), "프로그램 단위 밖의 시드 INSERT");
      assert.ok(!allTables.includes("v_id") && !allTables.includes("v_status"), "INTO 변수");

      const coverage = json(root, "_meta.json").adapter_coverage;
      assert.equal(coverage.extensions.find((item) => item.extension === ".pkb")?.level, "PARTIAL");
      assert.ok(!coverage.unsupported_files.some((file) => file.endsWith(".pkb")), "더 이상 discovery-only가 아니다");
      assert.equal(assessTargetCoverage(coverage, "db/install.sql").decision, "READ", "PL/SQL이 든 .sql은 원문 확인 후 진행(READ)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 4MB를 넘는 파일(예: 객체가 한 파일에 몰린 DB 덤프)이 인덱스에서 조용히 사라지던 문제.
   * 빠지더라도 _meta.excluded_sources에 사유가 남아야 "왜 인덱스에 없지"를 추적할 수 있다.
   */
  register("4MB 초과 파일은 인덱싱하지 않되 제외 사유(too-large)를 기록한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/dump/all_objects.sql", "-- filler line for size\n".repeat(190000));
      write(root, "src/App.js", "function appMain(){ return 1; }\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const excluded = json(root, "_meta.json").excluded_sources;
      assert.equal(excluded.by_reason["too-large"], 1, JSON.stringify(excluded));
      assert.ok(excluded.files.some((f) => f.startsWith("db/dump/all_objects.sql (too-large)")), JSON.stringify(excluded.files));
      assert.ok(json(root, "symbols.json").symbols.some((item) => item.id.includes("appMain")), "나머지 소스는 정상 인덱싱");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * init 재인덱싱이 _ai_patch.json을 말없이 지워 analyzer(LLM)의 판정이 사라지던 문제(실측 2026-11-05).
   * 지우지 않고 _ai_patch.prev.json으로 보존하고, incremental은 기존대로 그 자리에서 유지한다.
   */
  register("init 재인덱싱은 _ai_patch.json을 지우지 않고 _ai_patch.prev.json으로 보존한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "src/App.js", "function appMain(){ return helper(); }\nfunction helper(){ return 1; }\n");
      const patchPath = join(root, "_workspace", "index", "_ai_patch.json");
      const prevPath = join(root, "_workspace", "index", "_ai_patch.prev.json");
      const patchText = JSON.stringify({ version: 1, operations: [] });

      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      write(root, "_workspace/index/_ai_patch.json", patchText);

      buildIndex({ root, mode: "incremental", tier: "Standard", config: null });
      assert.ok(existsSync(patchPath), "incremental은 패치를 그대로 둔다");
      assert.ok(!existsSync(prevPath), "incremental은 백업을 만들지 않는다");

      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      assert.ok(!existsSync(patchPath), "init은 이전 패치를 적용하지 않는다");
      assert.ok(existsSync(prevPath), "init은 패치를 삭제하지 않고 보존한다");
      assert.equal(readFileSync(prevPath, "utf8"), patchText, "보존된 내용이 원본과 같다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 인덱서가 만드는 dispatch 엣지를 call_graph 스키마 enum이 허용하지 않아, 디스패치 규칙이 있는 모든 프로젝트가
   * validate-harness에서 PLUGIN_INDEX_CONTRACT로 실패하던 문제(실측 2026-11-05: 68건).
   */
  register("dispatch 엣지가 있는 인덱스는 플러그인 계약(스키마) 검증을 통과한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "WEB-INF/web.xml", `<web-app><servlet><servlet-name>ajax</servlet-name><servlet-class>acme.frame.servlet.AjaxController</servlet-class></servlet>
<servlet-mapping><servlet-name>ajax</servlet-name><url-pattern>/TransData.do</url-pattern></servlet-mapping></web-app>`);
      write(root, "WEB-INF/config/app-common.xml", `<beans><bean id="CategoryService" class="acme.lms.service.CategoryService"/></beans>`);
      write(root, "WEB-INF/src/acme/lms/service/CategoryService.java", `package acme.lms.service;
public class CategoryService extends BaseService {
  public DataSet doListChildren(Parameter param) throws SQLException {
    DataSet dataSet = createDataSet();
    dataSet.set("rtList", createDataAccesser(null).query("CATEGORY_CHILD_S01", "x"));
    return dataSet;
  }
}
`);
      write(root, "WEB-INF/jsp/back/task/checkList.jsp", `<%@ page contentType="text/html; charset=UTF-8" %>
<script>
function onInitAjax() {
  $.ajax({ type: "POST", url: CONTEXT_PATH + "/TransData.do", dataType: "html",
    data: "worker=CategoryService&action=listChildren&no=" + no, success: onResult });
}
function onResult(request) { var data = transData(request); $('#n').val(data.rtList[1][1]); }
</script>`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const graph = json(root, "call_graph.json");
      assert.ok(graph.edges.some((edge) => edge.type === "dispatch"), `dispatch 엣지가 만들어져야 검증 의미가 있다: ${JSON.stringify(graph.edges.map((e) => e.type))}`);
      const result = validateHarness({ root, pluginRoot: PLUGIN_ROOT });
      const contract = result.checks.filter((item) => item.code === "PLUGIN_INDEX_CONTRACT");
      assert.equal(contract.length, 0, JSON.stringify(contract.slice(0, 3)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 오라클 DBMS_METADATA.GET_DDL 출력은 닫는 괄호 뒤에 SEGMENT/STORAGE/TABLESPACE 꼬리절이 붙는다.
   * 예전 CREATE TABLE 정규식(`\)\s*;`)은 이 모양에 하나도 걸리지 않아 덤프한 DDL의 테이블이 통째로 사라졌다(실측 2026-11-05).
   */
  register("오라클 DDL 덤프의 CREATE TABLE을 꼬리절이 붙어도 컬럼·PK·기본값·인덱스까지 읽는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/dump/tables.sql", `
  CREATE TABLE "HRD"."TB_ENROLL"
   (\t"ENROLL_NO" NUMBER(10,0) NOT NULL ENABLE,
\t"MEMBER_ID" VARCHAR2(20 BYTE) NOT NULL ENABLE,
\t"STATUS" VARCHAR2(2 BYTE) DEFAULT 'A',
\t"REG_DT" DATE DEFAULT SYSDATE,
\t CONSTRAINT "PK_TB_ENROLL" PRIMARY KEY ("ENROLL_NO")
  USING INDEX PCTFREE 10 INITRANS 2 MAXTRANS 255 COMPUTE STATISTICS
  STORAGE(INITIAL 65536 NEXT 1048576 MINEXTENTS 1 MAXEXTENTS 2147483645
  PCTINCREASE 0 FREELISTS 1 FREELIST GROUPS 1 BUFFER_POOL DEFAULT FLASH_CACHE DEFAULT CELL_FLASH_CACHE DEFAULT)
  TABLESPACE "USERS"  ENABLE
   ) SEGMENT CREATION IMMEDIATE
  PCTFREE 10 PCTUSED 40 INITRANS 1 MAXTRANS 255 NOCOMPRESS LOGGING
  STORAGE(INITIAL 65536 NEXT 1048576 MINEXTENTS 1 MAXEXTENTS 2147483645
  PCTINCREASE 0 FREELISTS 1 FREELIST GROUPS 1 BUFFER_POOL DEFAULT FLASH_CACHE DEFAULT CELL_FLASH_CACHE DEFAULT)
  TABLESPACE "USERS" ;

  -- it's a comment with an apostrophe that must not unbalance anything
  CREATE TABLE "HRD"."TB_COURSE"
   (\t"COURSE_CD" VARCHAR2(10 BYTE) NOT NULL ENABLE,
\t"PRICE" NUMBER(12,2) DEFAULT 0,
\t CONSTRAINT "PK_TB_COURSE" PRIMARY KEY ("COURSE_CD") USING INDEX TABLESPACE "USERS"  ENABLE
   ) SEGMENT CREATION IMMEDIATE TABLESPACE "USERS" ;

  CREATE GLOBAL TEMPORARY TABLE "HRD"."TMP_WORK" (\t"ENROLL_NO" NUMBER ) ON COMMIT PRESERVE ROWS ;

  CREATE UNIQUE INDEX "HRD"."UX_ENROLL_MEMBER" ON "HRD"."TB_ENROLL" ("MEMBER_ID", "STATUS") PCTFREE 10 TABLESPACE "USERS" ;

  ALTER TABLE "HRD"."TB_ENROLL" ADD CONSTRAINT "FK_ENROLL_COURSE" FOREIGN KEY ("MEMBER_ID") REFERENCES "HRD"."TB_COURSE" ("COURSE_CD") ENABLE;
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema._meta.source, "ddl", JSON.stringify(schema._meta));
      const byName = Object.fromEntries(schema.tables.map((table) => [table.name, table]));
      assert.equal(Object.keys(byName).sort().join(","), "HRD.TB_COURSE,HRD.TB_ENROLL,HRD.TMP_WORK", Object.keys(byName).join(","));
      const enroll = byName["HRD.TB_ENROLL"];
      assert.equal(enroll.schema, "HRD");
      assert.equal(enroll.columns.map((column) => column.name).join(","), "ENROLL_NO,MEMBER_ID,STATUS,REG_DT");
      assert.equal(enroll.primary_key.join(","), "ENROLL_NO");
      assert.equal(enroll.columns.find((column) => column.name === "STATUS").default, "'A'");
      assert.equal(enroll.columns.find((column) => column.name === "REG_DT").default, "SYSDATE");
      assert.equal(enroll.columns.find((column) => column.name === "MEMBER_ID").nullable, false);
      assert.equal(enroll.indexes.length, 1, "스키마가 붙은 인덱스 이름");
      assert.equal(enroll.indexes[0].name, "UX_ENROLL_MEMBER");
      assert.equal(enroll.indexes[0].unique, true);
      assert.equal(byName["HRD.TB_COURSE"].columns.length, 2, "앞 테이블의 꼬리절이 뒤 테이블을 삼키지 않는다");
      assert.equal(enroll.foreign_keys.length, 1, "ALTER TABLE FK");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("뷰·시퀀스·시노님을 schema.json에 담고 뷰는 의존 테이블을 남긴다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/objects.ddl", `
CREATE TABLE TB_ENROLL (ENROLL_NO NUMBER, MEMBER_ID VARCHAR2(20));
CREATE TABLE TB_COURSE (COURSE_CD VARCHAR2(10));
CREATE OR REPLACE FORCE VIEW "HRD"."V_ENROLL_SUMMARY" ("MEMBER_ID", "CNT") AS
  SELECT E.MEMBER_ID, COUNT(*) AS CNT FROM TB_ENROLL E JOIN TB_COURSE C ON C.COURSE_CD = E.MEMBER_ID GROUP BY E.MEMBER_ID;
CREATE MATERIALIZED VIEW MV_COURSE AS SELECT COURSE_CD FROM TB_COURSE;
CREATE SEQUENCE "HRD"."SEQ_ENROLL" MINVALUE 1 MAXVALUE 9999999999 INCREMENT BY 5 START WITH 100 CACHE 20 NOORDER NOCYCLE ;
CREATE OR REPLACE PUBLIC SYNONYM "ENROLL" FOR "HRD"."TB_ENROLL";
CREATE SYNONYM REMOTE_T FOR HRD.TB_COURSE@PROD_LINK;
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema.tables.length, 2, ".ddl 확장자도 DDL로 읽는다");
      const view = schema.views.find((item) => item.name === "HRD.V_ENROLL_SUMMARY");
      assert.ok(view, JSON.stringify(schema.views));
      assert.equal([...view.tables].sort().join(","), "TB_COURSE,TB_ENROLL");
      assert.equal(view.materialized, false);
      assert.equal(schema.views.find((item) => item.name === "MV_COURSE")?.materialized, true);
      const sequence = schema.sequences.find((item) => item.name === "HRD.SEQ_ENROLL");
      assert.equal(`${sequence.start_with}/${sequence.increment_by}`, "100/5");
      const synonym = schema.synonyms.find((item) => item.name === "ENROLL");
      assert.equal(`${synonym.target}|${synonym.public}`, "HRD.TB_ENROLL|true");
      const remote = schema.synonyms.find((item) => item.name === "REMOTE_T");
      assert.equal(`${remote.target}|${remote.db_link}`, "HRD.TB_COURSE|PROD_LINK");
      const result = validateHarness({ root, pluginRoot: PLUGIN_ROOT });
      assert.equal(result.checks.filter((item) => item.level === "FAIL" && /schema/i.test(item.message)).length, 0, JSON.stringify(result.checks.filter((item) => item.level === "FAIL").slice(0, 3)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 파서가 이미 만든 패키지·트리거 노드, 본문 SQL 사용처, 호출 엣지를 schema.json 한 곳에 모은다.
   * "이 테이블을 바꾸면 어느 프로시저가 영향받나", "이 프로시저를 누가 부르나(자바 포함)"가 한 번에 나와야 한다.
   */
  register("PL/SQL 프로시저·함수·트리거를 읽고 쓰는 테이블·호출 관계·외부 호출자와 함께 schema.json에 담는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/PKG_ENROLL.pks", `CREATE OR REPLACE PACKAGE HRD.PKG_ENROLL AS
  PROCEDURE ENROLL(p_member VARCHAR2);
  FUNCTION IS_FULL(p_course VARCHAR2) RETURN NUMBER;
END PKG_ENROLL;
/
`);
      write(root, "db/PKG_ENROLL.pkb", `CREATE OR REPLACE PACKAGE BODY HRD.PKG_ENROLL AS
  PROCEDURE ENROLL(p_member VARCHAR2) IS
  BEGIN
    IF IS_FULL('X') = 1 THEN RETURN; END IF;
    INSERT INTO TB_ENROLL (MEMBER_ID) VALUES (p_member);
  END ENROLL;

  FUNCTION IS_FULL(p_course VARCHAR2) RETURN NUMBER IS
    v_cnt NUMBER;
  BEGIN
    SELECT COUNT(*) INTO v_cnt FROM TB_ENROLL E, TB_COURSE C WHERE C.COURSE_CD = p_course;
    RETURN v_cnt;
  END IS_FULL;
END PKG_ENROLL;
/
`);
      write(root, "db/PKG_ONLY_SPEC.pks", `CREATE OR REPLACE PACKAGE HRD.PKG_ONLY_SPEC AS
  PROCEDURE LOST_LOGIC(p_id NUMBER);
END PKG_ONLY_SPEC;
/
`);
      write(root, "db/PROC_CLEANUP.prc", `CREATE OR REPLACE PROCEDURE HRD.PROC_CLEANUP IS
BEGIN
  DELETE FROM TB_ENROLL_LOG WHERE 1 = 1;
END;
/
`);
      write(root, "db/TRG_ENROLL_AUDIT.trg", `CREATE OR REPLACE TRIGGER HRD.TRG_ENROLL_AUDIT
AFTER INSERT OR UPDATE ON HRD.TB_ENROLL
FOR EACH ROW
BEGIN
  INSERT INTO TB_ENROLL_LOG (ENROLL_NO) VALUES (:NEW.ENROLL_NO);
END;
/
`);
      write(root, "src/EnrollService.java", `package acme.lms;
public class EnrollService {
  public void doEnroll(Parameter p) {
    CallableStatement cs = conn.prepareCall("{call HRD.PKG_ENROLL.ENROLL(?)}");
  }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema._meta.source, "derived-from-sql", "_meta.source는 테이블의 출처다 — DDL이 없고 본문 SQL에서 유도한 테이블뿐");

      const enroll = schema.procedures.find((item) => item.id === "PKG_ENROLL.ENROLL");
      assert.ok(enroll, JSON.stringify(schema.procedures.map((item) => item.id)));
      assert.equal(enroll.kind, "procedure");
      assert.equal(enroll.package, "PKG_ENROLL");
      assert.equal(enroll.implemented, true);
      assert.equal(enroll.file, "db/PKG_ENROLL.pkb", "본문 파일이 file");
      assert.equal(enroll.spec_file, "db/PKG_ENROLL.pks");
      assert.equal(enroll.tables_written.join(","), "TB_ENROLL");
      assert.equal(enroll.calls.join(","), "PKG_ENROLL.IS_FULL");
      assert.equal(enroll.external_callers.join(","), "acme.lms.EnrollService.doEnroll", "자바 호출자");

      const isFull = schema.functions.find((item) => item.id === "PKG_ENROLL.IS_FULL");
      assert.equal(isFull.kind, "function");
      assert.equal([...isFull.tables_read].sort().join(","), "TB_COURSE,TB_ENROLL");
      assert.equal(isFull.called_by.join(","), "PKG_ENROLL.ENROLL");

      const specOnly = schema.procedures.find((item) => item.id === "PKG_ONLY_SPEC.LOST_LOGIC");
      assert.equal(specOnly.implemented, false, "본문이 덤프에 없으면 읽지 못했다고 표시");

      const standalone = schema.procedures.find((item) => item.id === "PROC_CLEANUP");
      assert.equal(standalone.package, null);
      assert.equal(standalone.tables_written.join(","), "TB_ENROLL_LOG");

      const trigger = schema.triggers.find((item) => item.id === "TRG_ENROLL_AUDIT");
      assert.equal(trigger.table, "TB_ENROLL");
      assert.equal(trigger.events.join(","), "INSERT,UPDATE");
      assert.equal(trigger.tables_written.join(","), "TB_ENROLL_LOG");

      const result = validateHarness({ root, pluginRoot: PLUGIN_ROOT });
      const contract = result.checks.filter((item) => item.level === "FAIL");
      assert.equal(contract.length, 0, JSON.stringify(contract.slice(0, 3)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * db_dump_paths — 덤프는 보통 test·build·vendor 같은 이름의 폴더나 4MB를 넘는 한 파일로 온다.
   * 그 폴더만큼은 제외 규칙과 크기 상한에서 풀어 준다. 설정이 없으면 예전과 같이 제외·기록된다.
   */
  register("db_dump_paths 폴더는 테스트·벤더 제외와 4MB 상한에서 풀어 읽는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      // .sql 로 둔다 — .pkb 같은 오라클 전용 확장자는 설정 없이도 덤프로 취급되어 제외되지 않는다(아래 db_source 테스트)
      write(root, "test/oracle/PKG_T.sql", `CREATE OR REPLACE PACKAGE BODY PKG_T AS
  PROCEDURE RUN_T IS BEGIN DELETE FROM TB_T; END RUN_T;
END PKG_T;
/
`);
      // 4MB를 넘는 한 파일 덤프 — 앞은 채움 줄, 끝에 실제 테이블 하나
      write(root, "test/oracle/big.sql", "-- filler line for size padding\n".repeat(140000) + `CREATE TABLE "HRD"."TB_BIG" ("ID" NUMBER NOT NULL, CONSTRAINT "PK_BIG" PRIMARY KEY ("ID")) TABLESPACE "USERS";\n`);
      write(root, "src/App.js", "function appMain(){ return 1; }\n");

      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      let excluded = json(root, "_meta.json").excluded_sources;
      assert.ok(excluded.by_reason["too-large"] >= 1, `설정 없이는 상한에 걸린다: ${JSON.stringify(excluded.by_reason)}`);
      assert.ok(!json(root, "symbols.json").symbols.some((item) => item.id === "PKG_T"), "설정 없이는 test 폴더가 제외된다");

      write(root, "_workspace/indexer-config.json", JSON.stringify({ db_dump_paths: ["test/oracle", "../outside", "/abs/path"] }));
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      excluded = json(root, "_meta.json").excluded_sources;
      assert.ok(!excluded.by_reason["too-large"], JSON.stringify(excluded.by_reason));
      assert.ok(json(root, "symbols.json").symbols.some((item) => item.id === "PKG_T"), "덤프 폴더는 test 제외를 받지 않는다");
      const schema = json(root, "schema.json");
      assert.ok(schema.tables.some((table) => table.name === "HRD.TB_BIG" && table.primary_key.join(",") === "ID"), "큰 덤프 안의 테이블");
      assert.ok(json(root, "symbols.json").symbols.some((item) => item.id.includes("appMain")), "나머지 소스는 그대로");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * JS·JSP 인라인 스크립트·PowerBuilder도 type:"function" 심볼을 만든다. schema.json의 functions는 PL/SQL만 담아야 한다
   * (실측 2026-11-05: PL/SQL이 없는 xu25-server에서 functions가 1,320개로 나왔다 — 전부 JSP의 JS 함수).
   */
  register("schema.json의 functions·procedures에는 다른 언어의 함수가 섞이지 않는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "web/app.js", `function submitOrder(){ return validateOrder(); }
function validateOrder(){ return true; }
`);
      write(root, "WEB-INF/jsp/list.jsp", `<script>function onSearch(){ return 1; }</script>
`);
      write(root, "db/F_PRICE.fnc", `CREATE OR REPLACE FUNCTION HRD.F_PRICE(p_cd VARCHAR2) RETURN NUMBER IS BEGIN RETURN 1; END;
/
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema.functions.map((item) => item.id).join(","), "F_PRICE", JSON.stringify(schema.functions.map((item) => item.id)));
      assert.equal(schema.procedures.length, 0, JSON.stringify(schema.procedures.map((item) => item.id)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * 초기화가 "DB 쪽을 얼마나 읽었나 / 무엇이 빠졌나"를 말할 수 있어야 한다. 자바·XML이 부르는데 이 저장소에 정의가 없는
   * 프로시저를 호출 횟수 순으로 남기면 덤프를 요청할 때 "이 프로시저 소스를 내보내 주세요"를 정확히 짚을 수 있다.
   * 오라클 소스 전용 확장자(.prc 등)는 설정 없이도 덤프로 취급해 4MB 상한을 풀어 준다.
   */
  register("_meta.db_source는 정의가 없는 프로시저를 호출 횟수 순으로 기록하고 덤프가 있으면 줄어든다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "src/A.java", `package acme;
public class A {
  public void one() { conn.prepareCall("{call PR_A(?)}"); }
  public void two() { conn.prepareCall("{call PR_A(?)}"); }
  public void three() { conn.prepareCall("{call HRD.PR_B(?)}"); }
}
`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      let db = json(root, "_meta.json").db_source;
      assert.ok(db, "정의 없는 프로시저만 있어도 현황을 남긴다");
      assert.equal(db.undefined_procedures.items.map((item) => `${item.name}:${item.callers}`).join(","), "PR_A:2,HRD.PR_B:1", JSON.stringify(db.undefined_procedures));
      assert.ok(db.undefined_procedures.items[0].first_call.startsWith("src/A.java:"), "첫 호출 위치");
      assert.equal(db.procedures, 0);
      assert.equal(json(root, "_analysis_input.json").db_source.undefined_procedures.count, 2, "analyzer 입력에도 실린다");

      // 설정 없이 PR_A 소스를 4MB 넘는 .prc 로 둔다 — 전용 확장자라 상한에서 풀린다
      write(root, "db/PR_A.prc", "-- filler line for size padding\n".repeat(140000) + `CREATE OR REPLACE PROCEDURE HRD.PR_A (p_id IN NUMBER) IS BEGIN DELETE FROM TB_X WHERE ID = p_id; END;\n/\n`);
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      db = json(root, "_meta.json").db_source;
      assert.ok(!json(root, "_meta.json").excluded_sources.by_reason["too-large"], "전용 확장자는 too-large 로 빠지지 않는다");
      assert.equal(db.undefined_procedures.count, 1, JSON.stringify(db.undefined_procedures));
      assert.equal(db.undefined_procedures.items[0].name, "HRD.PR_B");
      assert.equal(db.procedures, 1);
      assert.equal(db.source_files, 1);
      const schema = json(root, "schema.json");
      assert.equal(schema.procedures.find((item) => item.id === "PR_A").external_callers.length, 2, "자바 호출자 2곳이 프로시저에 붙는다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("DB 소스도 호출도 없는 프로젝트에는 db_source를 만들지 않는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "src/App.js", "function appMain(){ return 1; }\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      assert.ok(!("db_source" in json(root, "_meta.json")));
      assert.ok(!("db_source" in json(root, "_analysis_input.json")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * DDL 범용화 — MSSQL(SSMS 스크립트) · MySQL(mysqldump) · PostgreSQL(pg_dump). 방언마다 식별자 따옴표·꼬리절·제약 문법이 다르다.
   * 실제 DB 출력이 아니라 각 도구가 내는 모양을 따른 픽스처다.
   */
  register("MSSQL 덤프: 대괄호 식별자·CLUSTERED·WITH CHECK ADD·GO 구분을 읽고 방언을 mssql로 기록한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/mssql.sql", "USE [HRD]\nGO\nSET ANSI_NULLS ON\nGO\nSET QUOTED_IDENTIFIER ON\nGO\nCREATE TABLE [dbo].[TB_COURSE](\n\t[COURSE_CD] [nvarchar](20) NOT NULL,\n\t[COURSE_NM] [nvarchar](200) NULL,\n\t[PRICE] [decimal](12, 2) NULL,\n CONSTRAINT [PK_TB_COURSE] PRIMARY KEY CLUSTERED\n(\n\t[COURSE_CD] ASC\n)WITH (PAD_INDEX = OFF, STATISTICS_NORECOMPUTE = OFF, IGNORE_DUP_KEY = OFF) ON [PRIMARY]\n) ON [PRIMARY]\nGO\nCREATE TABLE [dbo].[TB_ENROLL](\n\t[ENROLL_NO] [bigint] IDENTITY(1,1) NOT NULL,\n\t[USER_NO] [nvarchar](20) NOT NULL,\n\t[COURSE_CD] [nvarchar](20) NOT NULL,\n\t[STATUS] [char](1) NULL,\n\t[REG_DT] [datetime] NOT NULL,\n CONSTRAINT [PK_TB_ENROLL] PRIMARY KEY CLUSTERED\n(\n\t[ENROLL_NO] ASC\n)WITH (PAD_INDEX = OFF, STATISTICS_NORECOMPUTE = OFF) ON [PRIMARY]\n) ON [PRIMARY]\nGO\nALTER TABLE [dbo].[TB_ENROLL]  WITH CHECK ADD  CONSTRAINT [FK_ENROLL_COURSE] FOREIGN KEY([COURSE_CD])\nREFERENCES [dbo].[TB_COURSE] ([COURSE_CD])\nGO\nCREATE UNIQUE NONCLUSTERED INDEX [UX_ENROLL] ON [dbo].[TB_ENROLL]\n(\n\t[USER_NO] ASC,\n\t[COURSE_CD] ASC\n)WITH (PAD_INDEX = OFF, STATISTICS_NORECOMPUTE = OFF) ON [PRIMARY]\nGO\nCREATE VIEW [dbo].[V_ENROLL_CNT]\nAS\nSELECT COURSE_CD, COUNT(*) AS CNT FROM dbo.TB_ENROLL GROUP BY COURSE_CD\nGO\nCREATE SEQUENCE [dbo].[SEQ_NOTICE] AS [bigint] START WITH 100 INCREMENT BY 5\nGO\nCREATE SYNONYM [dbo].[ENROLL] FOR [HRD].[dbo].[TB_ENROLL]\nGO\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema._meta.dialect, "mssql", JSON.stringify(schema._meta));
      const byName = Object.fromEntries(schema.tables.map((table) => [table.name, table]));
      assert.equal(Object.keys(byName).sort().join(","), "dbo.TB_COURSE,dbo.TB_ENROLL");
      assert.equal(byName["dbo.TB_COURSE"].columns.length, 3, "GO·ON [PRIMARY] 꼬리절이 컬럼을 오염시키지 않는다");
      assert.equal(byName["dbo.TB_COURSE"].columns.find((c) => c.name === "COURSE_CD").type, "nvarchar(20)");
      assert.equal(byName["dbo.TB_COURSE"].columns.find((c) => c.name === "PRICE").type, "decimal(12, 2)");
      assert.equal(byName["dbo.TB_COURSE"].primary_key.join(","), "COURSE_CD", "PRIMARY KEY CLUSTERED (... ASC)");
      assert.equal(byName["dbo.TB_ENROLL"].primary_key.join(","), "ENROLL_NO");
      assert.equal(byName["dbo.TB_ENROLL"].foreign_keys.length, 1, "WITH CHECK ADD CONSTRAINT");
      assert.equal(byName["dbo.TB_ENROLL"].foreign_keys[0].references_table, "dbo.TB_COURSE");
      assert.equal(byName["dbo.TB_ENROLL"].indexes[0].name, "UX_ENROLL");
      assert.equal(byName["dbo.TB_ENROLL"].indexes[0].columns.join(","), "USER_NO,COURSE_CD", "NONCLUSTERED INDEX ... (a ASC, b ASC)");
      assert.equal(byName["dbo.TB_ENROLL"].indexes[0].unique, true);
      assert.equal(schema.views.find((v) => v.name === "dbo.V_ENROLL_CNT")?.tables.join(","), "dbo.TB_ENROLL", "뷰 본문은 GO 에서 끝난다");
      assert.equal(schema.sequences[0].start_with + "/" + schema.sequences[0].increment_by, "100/5");
      assert.equal(schema.synonyms[0].target, "HRD.dbo.TB_ENROLL");
      assert.equal(validateHarness({ root, pluginRoot: PLUGIN_ROOT }).checks.filter((item) => item.level === "FAIL").length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("MySQL 덤프: 백틱·ENGINE=·인라인 KEY·/*!50001*/로 감싼 뷰를 읽고 방언을 mysql로 기록한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/mysql.sql", "-- MySQL dump 10.13  Distrib 8.0\n/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\nDROP TABLE IF EXISTS `tb_course`;\n/*!40101 SET @saved_cs_client     = @@character_set_client */;\nCREATE TABLE `tb_course` (\n  `course_cd` varchar(20) NOT NULL,\n  `course_nm` varchar(200) DEFAULT NULL,\n  `price` decimal(12,2) unsigned DEFAULT '0.00',\n  PRIMARY KEY (`course_cd`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;\nDROP TABLE IF EXISTS `tb_enroll`;\nCREATE TABLE `tb_enroll` (\n  `enroll_no` bigint(20) NOT NULL AUTO_INCREMENT,\n  `user_no` varchar(20) NOT NULL,\n  `course_cd` varchar(20) NOT NULL,\n  `status` char(1) DEFAULT 'A',\n  `reg_dt` datetime DEFAULT CURRENT_TIMESTAMP,\n  PRIMARY KEY (`enroll_no`),\n  UNIQUE KEY `ux_enroll` (`user_no`,`course_cd`),\n  KEY `idx_reg` (`reg_dt`),\n  CONSTRAINT `fk_enroll_course` FOREIGN KEY (`course_cd`) REFERENCES `tb_course` (`course_cd`) ON DELETE CASCADE\n) ENGINE=InnoDB AUTO_INCREMENT=10 DEFAULT CHARSET=utf8mb4;\n/*!50001 CREATE ALGORITHM=UNDEFINED */\n/*!50013 DEFINER=`root`@`%` SQL SECURITY DEFINER */\n/*!50001 VIEW `v_enroll_cnt` AS select `tb_enroll`.`course_cd` AS `course_cd`,count(0) AS `cnt` from `tb_enroll` group by `tb_enroll`.`course_cd` */;\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema._meta.dialect, "mysql", JSON.stringify(schema._meta));
      const byName = Object.fromEntries(schema.tables.map((table) => [table.name, table]));
      assert.equal(Object.keys(byName).sort().join(","), "tb_course,tb_enroll");
      const enroll = byName.tb_enroll;
      assert.equal(enroll.columns.map((c) => c.name).join(","), "enroll_no,user_no,course_cd,status,reg_dt", "KEY·UNIQUE KEY 줄이 가짜 컬럼이 되면 안 된다");
      assert.equal(enroll.primary_key.join(","), "enroll_no");
      assert.equal(enroll.columns.find((c) => c.name === "status").default, "'A'");
      assert.equal(enroll.columns.find((c) => c.name === "reg_dt").default, "CURRENT_TIMESTAMP");
      assert.equal(enroll.indexes.map((i) => i.name + (i.unique ? ":U" : "")).sort().join(","), "idx_reg,ux_enroll:U");
      assert.equal(enroll.indexes.find((i) => i.name === "ux_enroll").columns.join(","), "user_no,course_cd");
      assert.equal(enroll.foreign_keys[0].references_table, "tb_course");
      assert.equal(byName.tb_course.columns.find((c) => c.name === "price").default, "'0.00'");
      assert.equal(schema.views.find((v) => v.name === "v_enroll_cnt")?.tables.join(","), "tb_enroll", "버전 조건부 주석으로 감싼 뷰");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("PostgreSQL 덤프: 다단어 타입·ALTER TABLE ONLY·USING btree·::캐스트 기본값을 읽고 방언을 postgresql로 기록한다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/pg.sql", "--\n-- PostgreSQL database dump\n--\nSET statement_timeout = 0;\nSET search_path = public, pg_catalog;\n\nCREATE TABLE public.tb_course (\n    course_cd character varying(20) NOT NULL,\n    course_nm character varying(200),\n    price numeric(12,2) DEFAULT 0\n);\nALTER TABLE public.tb_course OWNER TO app;\n\nCREATE TABLE public.tb_enroll (\n    enroll_no bigint NOT NULL,\n    user_no character varying(20) NOT NULL,\n    course_cd character varying(20) NOT NULL,\n    status character(1) DEFAULT 'A'::bpchar,\n    reg_dt timestamp without time zone DEFAULT now()\n);\nALTER TABLE public.tb_enroll OWNER TO app;\n\nCREATE SEQUENCE public.tb_enroll_enroll_no_seq\n    START WITH 1\n    INCREMENT BY 1\n    NO MINVALUE\n    NO MAXVALUE\n    CACHE 1;\n\nALTER TABLE ONLY public.tb_course\n    ADD CONSTRAINT tb_course_pkey PRIMARY KEY (course_cd);\n\nALTER TABLE ONLY public.tb_enroll\n    ADD CONSTRAINT tb_enroll_pkey PRIMARY KEY (enroll_no);\n\nALTER TABLE ONLY public.tb_enroll\n    ADD CONSTRAINT fk_enroll_course FOREIGN KEY (course_cd) REFERENCES public.tb_course(course_cd);\n\nCREATE UNIQUE INDEX ux_enroll ON public.tb_enroll USING btree (user_no, course_cd);\n\nCREATE VIEW public.v_enroll_cnt AS\n SELECT tb_enroll.course_cd,\n    count(*) AS cnt\n   FROM public.tb_enroll\n  GROUP BY tb_enroll.course_cd;\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema._meta.dialect, "postgresql", JSON.stringify(schema._meta));
      const byName = Object.fromEntries(schema.tables.map((table) => [table.name, table]));
      assert.equal(Object.keys(byName).sort().join(","), "public.tb_course,public.tb_enroll");
      const enroll = byName["public.tb_enroll"];
      assert.equal(enroll.columns.find((c) => c.name === "user_no").type, "character varying(20)");
      assert.equal(enroll.columns.find((c) => c.name === "reg_dt").type, "timestamp without time zone");
      assert.equal(enroll.columns.find((c) => c.name === "reg_dt").default, "now()");
      assert.equal(enroll.columns.find((c) => c.name === "status").default, "'A'");
      assert.equal(enroll.primary_key.join(","), "enroll_no", "ALTER TABLE ONLY ... ADD CONSTRAINT ... PRIMARY KEY");
      assert.equal(enroll.foreign_keys[0].references_table, "public.tb_course", "REFERENCES public.tb_course(course_cd) — 괄호 앞 공백 없음");
      assert.equal(enroll.indexes[0].name + ":" + enroll.indexes[0].columns.join("+"), "ux_enroll:user_no+course_cd", "USING btree");
      assert.equal(schema.views.find((v) => v.name === "public.v_enroll_cnt")?.tables.join(","), "public.tb_enroll");
      assert.equal(schema.sequences[0].name, "public.tb_enroll_enroll_no_seq");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * T-SQL · MySQL · PL/pgSQL 루틴. 예전에는 .sql 에 CREATE PROCEDURE 가 있으면 DB 종류와 무관하게 오라클 PL/SQL 파서로 갔다.
   * 방언별 추출기가 같은 모양(schema.json 의 procedures·functions·triggers)을 내고, 자바 호출이 DB 루틴까지 이어져야 한다.
   */
  register("MSSQL 루틴: EXEC 호출·읽기/쓰기 테이블·트리거(inserted 제외)를 읽고 GO 뒤 시드 INSERT 를 섞지 않는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/mssql_routines.sql", "SET ANSI_NULLS ON\nGO\nCREATE PROCEDURE [dbo].[usp_apply_enroll]\n\t@user_no nvarchar(20),\n\t@course_cd nvarchar(20)\nAS\nBEGIN\n\tSET NOCOUNT ON;\n\tDECLARE @cnt int\n\tSELECT @cnt = COUNT(*) FROM dbo.TB_ENROLL WHERE USER_NO = @user_no AND COURSE_CD = @course_cd\n\tIF @cnt > 0 RETURN 1\n\tEXEC [dbo].[usp_log_action] @user_no, 'APPLY'\n\tINSERT INTO [dbo].[TB_ENROLL] (USER_NO, COURSE_CD, STATUS, REG_DT) VALUES (@user_no, @course_cd, 'A', GETDATE())\n\tUPDATE dbo.TB_COURSE SET PRICE = PRICE WHERE COURSE_CD = @course_cd\n\tRETURN 0\nEND\nGO\nCREATE PROCEDURE [dbo].[usp_log_action] @user nvarchar(20), @act nvarchar(10) AS\nBEGIN\n\tINSERT INTO dbo.TB_ENROLL_LOG (USER_NO, ACT) VALUES (@user, @act)\nEND\nGO\nCREATE FUNCTION [dbo].[fn_enroll_count](@course nvarchar(20)) RETURNS int AS\nBEGIN\n\tDECLARE @n int\n\tSELECT @n = COUNT(*) FROM dbo.TB_ENROLL WHERE COURSE_CD = @course\n\tRETURN @n\nEND\nGO\nCREATE TRIGGER [dbo].[trg_enroll_audit] ON [dbo].[TB_ENROLL] AFTER INSERT, UPDATE AS\nBEGIN\n\tINSERT INTO dbo.TB_ENROLL_LOG (USER_NO, ACT) SELECT USER_NO, 'TRG' FROM inserted\nEND\nGO\nINSERT INTO dbo.TB_COURSE (COURSE_CD) VALUES ('SEED')\nGO\n");
      write(root, "src/Svc.java", "package acme;\npublic class Svc {\n  public void apply() { conn.prepareCall(\"{call dbo.usp_apply_enroll(?, ?)}\"); }\n  public void log() { conn.prepareCall(\"EXEC [dbo].[usp_log_action] ?, ?\"); }\n}\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema._meta.dialect, "mssql");
      const apply = schema.procedures.find((item) => item.id === "USP_APPLY_ENROLL");
      assert.ok(apply, JSON.stringify(schema.procedures.map((item) => item.id)));
      assert.equal(apply.dialect, "mssql");
      assert.equal(apply.package, null);
      assert.equal(apply.tables_read.join(","), "dbo.TB_ENROLL");
      assert.equal([...apply.tables_written].sort().join(","), "dbo.TB_COURSE,dbo.TB_ENROLL", "문장 끝 ; 없이도 INSERT·UPDATE 를 각각 센다");
      assert.equal(apply.calls.join(","), "USP_LOG_ACTION", "EXEC [dbo].[usp_log_action]");
      assert.equal(apply.external_callers.join(","), "acme.Svc.apply", "{call dbo.usp_apply_enroll} — 스키마 접두사가 붙어도 연결된다");
      assert.equal(schema.procedures.find((item) => item.id === "USP_LOG_ACTION").external_callers.join(","), "acme.Svc.log", "EXEC [dbo].[usp_log_action] ?, ?");
      assert.equal(schema.functions.find((item) => item.id === "FN_ENROLL_COUNT").tables_read.join(","), "dbo.TB_ENROLL");
      const trigger = schema.triggers.find((item) => item.id === "TRG_ENROLL_AUDIT");
      assert.equal(trigger.table, "TB_ENROLL");
      assert.equal(trigger.events.join(","), "INSERT,UPDATE");
      assert.equal(trigger.tables_written.join(","), "dbo.TB_ENROLL_LOG", "inserted 가상 테이블은 테이블이 아니다");
      assert.ok(![...schema.procedures, ...schema.functions, ...schema.triggers].some((item) => item.tables_written.includes("dbo.TB_COURSE") && item.id !== "USP_APPLY_ENROLL"), "GO 뒤 시드 INSERT 는 어느 루틴의 사용처도 아니다");
      assert.equal(json(root, "_meta.json").db_source.undefined_procedures.count, 0, "자바가 부르는 프로시저가 전부 덤프에 정의돼 있다");
      assert.equal(validateHarness({ root, pluginRoot: PLUGIN_ROOT }).checks.filter((item) => item.level === "FAIL").length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("MySQL 루틴: mysqldump 의 DELIMITER·조건부 주석으로 감싼 프로시저·트리거와 CALL 호출을 읽는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/mysql_routines.sql", "DELIMITER ;;\n/*!50003 CREATE*/ /*!50020 DEFINER=`root`@`%`*/ /*!50003 PROCEDURE `usp_apply_enroll`(IN p_user varchar(20), IN p_course varchar(20))\nBEGIN\n  DECLARE v_cnt INT;\n  SELECT COUNT(*) INTO v_cnt FROM tb_enroll WHERE user_no = p_user AND course_cd = p_course;\n  IF v_cnt = 0 THEN\n    INSERT INTO tb_enroll (user_no, course_cd, status) VALUES (p_user, p_course, 'A');\n    CALL usp_log_action(p_user, 'APPLY');\n  END IF;\nEND */;;\nDELIMITER ;\nDELIMITER ;;\n/*!50003 CREATE*/ /*!50020 DEFINER=`root`@`%`*/ /*!50003 PROCEDURE `usp_log_action`(IN p_user varchar(20), IN p_act varchar(10))\nBEGIN\n  INSERT INTO tb_enroll_log (user_no, act) VALUES (p_user, p_act);\nEND */;;\nDELIMITER ;\nDELIMITER ;;\n/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`%`*/ /*!50003 TRIGGER `trg_enroll_ai` AFTER INSERT ON `tb_enroll` FOR EACH ROW\nBEGIN\n  INSERT INTO tb_enroll_log (user_no, act) VALUES (NEW.user_no, 'TRG');\nEND */;;\nDELIMITER ;\nINSERT INTO tb_course (course_cd) VALUES ('SEED');\n");
      write(root, "src/Svc.java", "package acme;\npublic class Svc {\n  public void apply() { conn.prepareCall(\"{call usp_apply_enroll(?, ?)}\"); }\n  public void log() { conn.prepareCall(\"CALL usp_log_action(?, ?)\"); }\n}\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema._meta.dialect, "mysql");
      const apply = schema.procedures.find((item) => item.id === "USP_APPLY_ENROLL");
      assert.ok(apply, JSON.stringify(schema.procedures.map((item) => item.id)));
      assert.equal(apply.dialect, "mysql");
      assert.equal(apply.tables_read.join(","), "tb_enroll");
      assert.equal(apply.tables_written.join(","), "tb_enroll");
      assert.equal(apply.calls.join(","), "USP_LOG_ACTION", "CALL usp_log_action(...)");
      assert.equal(apply.external_callers.join(","), "acme.Svc.apply");
      assert.equal(schema.procedures.find((item) => item.id === "USP_LOG_ACTION").external_callers.join(","), "acme.Svc.log", "자바의 CALL usp_log_action(?, ?)");
      const trigger = schema.triggers.find((item) => item.id === "TRG_ENROLL_AI");
      assert.equal(trigger.table + ":" + trigger.events.join(","), "TB_ENROLL:INSERT");
      assert.equal(trigger.tables_written.join(","), "tb_enroll_log");
      assert.ok(![...schema.procedures, ...schema.triggers].some((item) => item.tables_written.includes("tb_course")), "DELIMITER 뒤 시드 INSERT 는 루틴의 사용처가 아니다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("PostgreSQL 루틴: $$ 본문 함수·프로시저·트리거(EXECUTE FUNCTION)와 PERFORM·CALL 호출을 읽는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/pg_routines.sql", "SET search_path = public, pg_catalog;\n\nCREATE FUNCTION public.fn_apply_enroll(p_user character varying, p_course character varying) RETURNS integer\n    LANGUAGE plpgsql\n    AS $$\nDECLARE\n  v_cnt integer;\nBEGIN\n  SELECT count(*) INTO v_cnt FROM public.tb_enroll WHERE user_no = p_user AND course_cd = p_course;\n  IF v_cnt > 0 THEN RETURN 1; END IF;\n  INSERT INTO public.tb_enroll (user_no, course_cd, status) VALUES (p_user, p_course, 'A');\n  PERFORM public.fn_log_action(p_user, 'APPLY');\n  RETURN 0;\nEND;\n$$;\nALTER FUNCTION public.fn_apply_enroll(p_user character varying, p_course character varying) OWNER TO app;\n\nCREATE FUNCTION public.fn_log_action(p_user character varying, p_act character varying) RETURNS void\n    LANGUAGE plpgsql\n    AS $$\nBEGIN\n  INSERT INTO public.tb_enroll_log (user_no, act) VALUES (p_user, p_act);\nEND;\n$$;\n\nCREATE FUNCTION public.fn_enroll_audit() RETURNS trigger\n    LANGUAGE plpgsql\n    AS $$\nBEGIN\n  INSERT INTO public.tb_enroll_log (user_no, act) VALUES (NEW.user_no, 'TRG');\n  RETURN NEW;\nEND;\n$$;\n\nCREATE PROCEDURE public.usp_archive(p_days integer)\n    LANGUAGE plpgsql\n    AS $$\nBEGIN\n  DELETE FROM public.tb_enroll WHERE reg_dt < now() - make_interval(days => p_days);\n  CALL public.fn_log_action('ARCHIVE', 'X');\nEND;\n$$;\n\nCREATE TRIGGER trg_enroll_audit AFTER INSERT OR UPDATE ON public.tb_enroll FOR EACH ROW EXECUTE FUNCTION public.fn_enroll_audit();\n\nINSERT INTO public.tb_course (course_cd) VALUES ('SEED');\n");
      write(root, "src/Svc.java", "package acme;\npublic class Svc {\n  public void apply() { conn.prepareCall(\"{? = call fn_apply_enroll(?, ?)}\"); }\n  public void archive() { conn.prepareCall(\"CALL usp_archive(?)\"); }\n}\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const schema = json(root, "schema.json");
      assert.equal(schema._meta.dialect, "postgresql");
      const apply = schema.functions.find((item) => item.id === "FN_APPLY_ENROLL");
      assert.ok(apply, JSON.stringify(schema.functions.map((item) => item.id)));
      assert.equal(apply.dialect, "postgresql");
      assert.equal(apply.tables_read.join(",") + "|" + apply.tables_written.join(","), "public.tb_enroll|public.tb_enroll");
      assert.equal(apply.calls.join(","), "FN_LOG_ACTION", "PERFORM public.fn_log_action(...)");
      assert.equal(apply.external_callers.join(","), "acme.Svc.apply", "{? = call fn_apply_enroll(?, ?)}");
      const archive = schema.procedures.find((item) => item.id === "USP_ARCHIVE");
      assert.equal(archive.kind, "procedure");
      assert.equal(archive.calls.join(","), "FN_LOG_ACTION", "CALL public.fn_log_action(...)");
      assert.equal(archive.external_callers.join(","), "acme.Svc.archive");
      assert.equal([...schema.functions.find((item) => item.id === "FN_LOG_ACTION").called_by].sort().join(","), "FN_APPLY_ENROLL,USP_ARCHIVE");
      const trigger = schema.triggers.find((item) => item.id === "TRG_ENROLL_AUDIT");
      assert.equal(trigger.table + ":" + trigger.events.join(","), "TB_ENROLL:INSERT,UPDATE");
      assert.equal(trigger.calls.join(","), "FN_ENROLL_AUDIT", "트리거 → EXECUTE FUNCTION");
      assert.equal(trigger.tables_written.length, 0, "본문 없는 트리거가 뒤의 시드 INSERT 를 삼키지 않는다");
      assert.equal(schema.functions.find((item) => item.id === "FN_ENROLL_AUDIT").called_by.join(","), "TRG_ENROLL_AUDIT");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /* 오라클 {call SCHEMA.PROC} 도 같은 이유로 연결되지 않았다 — 스키마 접두사를 패키지 한정자로 보고 후보를 버렸다. */
  register("스키마 접두사가 붙은 {call HRD.PR_X}도 정의된 독립 프로시저로 연결한다(오라클)", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "src/A.java", "package acme;\npublic class A { public void go() { conn.prepareCall(\"{call HRD.PR_X(?)}\"); } }\n");
      write(root, "db/PR_X.prc", "CREATE OR REPLACE PROCEDURE HRD.PR_X (p IN NUMBER) IS BEGIN DELETE FROM TB_T WHERE ID = p; END;\n/\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const proc = json(root, "schema.json").procedures.find((item) => item.id === "PR_X");
      assert.equal(proc.external_callers.join(","), "acme.A.go");
      assert.ok(!json(root, "_meta.json").db_source?.undefined_procedures?.count, "정의가 있으므로 정의 없는 프로시저가 아니다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  register("방언을 가릴 수 없는 .sql 프로시저는 예전처럼 오라클 경로로 읽는다(하위 호환)", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-"));
    try {
      write(root, "db/p.sql", "CREATE OR REPLACE PROCEDURE P_GEN IS\nBEGIN\n  UPDATE TB_A SET X = 1;\nEND;\n/\n");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const proc = json(root, "schema.json").procedures.find((item) => item.id === "P_GEN");
      assert.equal(proc.dialect, "oracle");
      assert.equal(proc.tables_written.join(","), "TB_A");
      assert.ok(!json(root, "_meta.json").adapter_coverage.partial_targets.some((t) => /T-SQL/.test(t.reason)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  /*
   * WinForms 실측(321만 줄): 메뉴가 `SelectMenuItem("화면ID")` 로 화면을 열어 "누가 이 화면을 여나"가 비었고,
   * `new 팝업().ShowDialog()` 처럼 만들자마자 부르는 호출도 리시버를 몰라 버려졌다.
   */
  register("화면 ID 문자열로 여는 호출과 new X().m() 호출을 잇는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-screen-"));
    try {
      write(root, "UI/DDA10010(기자재 POR).cs", "namespace HMD.DDA10.UI { public partial class DDA10010 : BaseForm { private void Search() { } } }");
      write(root, "UI/DZU10001.cs", [
        "namespace HMD.DZU10.UI {",
        "  public class DZU10001 : BaseForm {",
        "    private void menu_Click(object s, EventArgs e) { MenuControl.SelectMenuItem(\"DDA10010\", null); }",
        "    private void other_Click(object s, EventArgs e) { MenuControl.SelectMenuItem(\"NOPE9999\", null); }",
        "    private void custom_Click(object s, EventArgs e) { CommonUtil.fnOpenScreen(\"user\", \"DDA10010\"); }",
        "  }",
        "}",
      ].join("\n"));
      write(root, "src/com/x/OrderService.java", "package com.x; public class OrderService { public void save() { } }");
      write(root, "src/com/x/MainView.java", "package com.x; public class MainView { public void onOpen() { new OrderService().save(); } }");
      write(root, "_workspace/indexer-config.json", JSON.stringify({ screen_open_calls: ["CommonUtil.fnOpenScreen"] }));
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const edges = json(root, "call_graph.json").edges;
      const opens = edges.filter((edge) => edge.type === "screen_open");
      assert.equal(opens.length, 2, JSON.stringify(opens));
      assert.ok(opens.every((edge) => edge.to === "HMD.DDA10.UI.DDA10010"), "없는 화면 이름(NOPE9999)은 잇지 않는다");
      assert.ok(opens.some((edge) => edge.from.endsWith("menu_Click") && edge.evidence === 'SelectMenuItem("DDA10010")'));
      assert.ok(opens.some((edge) => edge.from.endsWith("custom_Click")), "설정에 더한 함수 이름도 잡는다");
      assert.ok(edges.some((edge) => edge.from === "com.x.MainView.onOpen" && edge.to === "com.x.OrderService.save"), "new X().m() 은 X.m 으로 잇는다");
      assert.equal(validateHarness({ root, pluginRoot: PLUGIN_ROOT }).status, "PASS", "screen_open 은 스키마의 엣지 종류에 있다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  /*
   * 함수 이름 목록에 없는 사내 함수(`fnGoScreen`)로 여는 화면. 인자 문자열이 **화면 클래스** 이름과 같을 때만 추정 연결한다.
   * 화면 판정: 상속을 따라 UI 기본 클래스(JFrame 등)에 닿거나, WinForms 디자이너 파일이 있거나, 디자이너 파일이 있는 형제가 2개 이상인
   * 외부 부모(BaseForm, DLL 에만 있음)를 상속한다. partial 클래스는 Designer.cs 쪽에 부모가 없어도 같은 id 로 합친다.
   */
  register("화면 클래스를 판정해 목록에 없는 함수로 여는 호출도 추정해 잇는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-screen-infer-"));
    try {
      write(root, "UI/A10(메인).cs", "namespace ui { public partial class A10 : BaseForm { void x() { } } }");
      write(root, "UI/A10(메인).Designer.cs", "namespace ui { partial class A10 { private void InitializeComponent() { } } }");
      write(root, "UI/A10P01.cs", "namespace ui { public partial class A10P01 : BaseForm { void y() { } } }");
      write(root, "UI/A10P01.Designer.cs", "namespace ui { partial class A10P01 { private void InitializeComponent() { } } }");
      write(root, "UI/A10P02.cs", "namespace ui { public class A10P02 : BaseForm { void z() { } } }");
      write(root, "UI/Menu.cs", "namespace ui { public class Menu : BaseForm { void go(object s) { CommonNav.fnGoScreen(this, \"A10P02\"); } void log() { Log.Write(\"OrderBiz\", 1); } } }");
      write(root, "Biz/OrderBiz.cs", "namespace biz { public class OrderBiz { public void Run() { } } }");
      write(root, "src/app/LoginView.java", "package app; public class LoginView extends JFrame { public void init() { } }");
      write(root, "src/app/Start.java", "package app; public class Start { public void main() { Navigator.go(\"LoginView\"); } }");
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const graph = json(root, "call_graph.json");
      const opens = graph.edges.filter((edge) => edge.type === "screen_open");
      assert.ok(opens.some((edge) => edge.to === "ui.A10P02" && edge.confidence === "MEDIUM" && edge.evidence === '추정 fnGoScreen("A10P02")'), JSON.stringify(opens));
      assert.ok(opens.some((edge) => edge.to === "app.LoginView" && edge.evidence.startsWith("추정 go(")), "JFrame 을 상속한 Java 화면");
      assert.ok(!opens.some((edge) => edge.to.endsWith("OrderBiz")), "화면이 아닌 클래스 이름과 같은 문자열은 잇지 않는다");
      assert.equal(graph._meta.screen_open.screen_classes, 5, "A10 · A10P01(디자이너) · A10P02 · Menu(형제 규칙) · LoginView(JFrame)");
      assert.ok(graph._meta.screen_open.inferred_open_calls.some((item) => item.call === "fnGoScreen"), "사이트의 화면 열기 함수 후보를 센다");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  /*
   * 현장 피드백(WinForms + WCF 쿼리 서비스, 2026-12): 서버 SQL 이 전부 `QXML/*.qxml` 의 `<query id="화면.쿼리">` 에 있는데
   * 확장자·속성형 id·이름만 적은 프로시저·점이 든 쿼리 ID 를 모두 놓쳐 sql_usage 가 비었다. 함께 나온 오탐도 고정한다.
   */
  register("쿼리 서비스 qxml 의 SQL·프로시저를 읽고 화면 코드의 쿼리 ID 와 잇는다", () => {
    const root = mkdtempSync(join(tmpdir(), "ax-indexer-qxml-"));
    try {
      write(root, "Service/PLM.E0.WS/QXML/E0_EA_010(입고계획).qxml", [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<queryMap><statements>",
        '  <query id="ORD_010.SELECT_LIST"><![CDATA[',
        "    SELECT a.ORD_NO FROM ORD_MST a, ORD_ITEM b",
        "    WHERE a.ORD_NO = b.ORD_NO AND a.ST IN (SELECT st FROM CODE_A x, CODE_B y WHERE x.k = y.k)",
        '  ]]><parameter name="X" dbType="Varchar2"/></query>',
        '  <query id="ORD_010.MERGE_ITEM"><![CDATA[ MERGE INTO ORD_ITEM t USING (SELECT :X AS ID FROM DUAL) s ON (t.ID = s.ID)',
        "    WHEN MATCHED THEN UPDATE SET t.QTY = 1 ]]></query>",
        '  <procedure id="ORD_010.SAVE"><![CDATA[PKG_ORDER.SAVE]]><parameter name="P" dbType="Varchar2"/></procedure>',
        '  <query id="ORD_010_SELECT_ONE"><![CDATA[ SELECT * FROM PLM.ORD_MST WHERE ORD_NO = :NO ]]></query>',
        "</statements></queryMap>",
      ].join("\n"));
      write(root, "Service/MOM.B0.WS/QXML/B0_COMMON.qxml", '<queryMap><query id="COMMON.SELECT_CODE"><![CDATA[ SELECT * FROM MOM.CODE_M ]]></query></queryMap>');
      write(root, "Service/PLM.B0.WS/QXML/B0_COMMON.qxml", '<queryMap><query id="COMMON.SELECT_CODE"><![CDATA[ SELECT * FROM PLM.CODE_M ]]></query></queryMap>');
      write(root, "Service/PLM.B0.WS/CodeService.cs", 'namespace svc { public class CodeService { public void Code() { Q.Run("COMMON.SELECT_CODE"); } } }');
      write(root, "Client/lib/Vendor.Grid.xml", '<?xml version="1.0"?>\n<doc><assembly><name>Vendor.Grid</name></assembly><members><member name="M:Vendor.Grid.Load"><example>SELECT * FROM SAMPLE_TABLE</example></member></members></doc>');
      write(root, "Client/UI/E0_EA_010.cs", [
        "namespace PLM.E0.UI {",
        "  public partial class E0_EA_010 : BaseForm {",
        "    private void Search() {",
        "      var requests = new List<string>();",
        '      QueryService.Execute("ORD_010.SELECT_LIST", requests);',
        '      QueryService.Execute("ORD_010.SAVE", requests);',
        '      QueryService.Execute("ORD_010_SELECT_ONE", requests);',
        "    }",
        "  }",
        "}",
      ].join("\n"));
      write(root, "Service/legacy/Old.qry", '<queryMap><query id="OLD.SELECT_A"><![CDATA[ SELECT * FROM OLD_A ]]></query></queryMap>');
      write(root, "Service/legacy/Batch.foo", "SELECT a FROM T1; SELECT b FROM T2; INSERT INTO T3 VALUES (1);");
      write(root, "_workspace/indexer-config.json", JSON.stringify({ sql_container_extensions: ["qry"] }));
      buildIndex({ root, mode: "init", tier: "Standard", config: null });
      const usage = json(root, "sql_usage.json");
      const sql = (id) => usage.sqls.find((item) => item.id === id);
      assert.equal(sql("ORD_010.SELECT_LIST")?.tables.slice().sort().join(","), "CODE_A,CODE_B,ORD_ITEM,ORD_MST", "쉼표 조인 뒤쪽 테이블과 서브쿼리 안 쉼표 조인까지");
      assert.equal(sql("ORD_010.MERGE_ITEM")?.tables.join(","), "ORD_ITEM", "MERGE … UPDATE SET 의 SET 은 테이블이 아니다");
      assert.ok(sql("OLD.SELECT_A"), "sql_container_extensions 로 연 확장자도 읽는다");
      assert.ok(!usage.sqls.some((item) => item.tables.includes("SAMPLE_TABLE")), ".NET API 문서 XML 은 읽지 않는다");
      const searchUses = usage.usages.filter((item) => item.method === "PLM.E0.UI.E0_EA_010.Search").map((item) => item.sql_id).sort();
      assert.equal(searchUses.join(","), "ORD_010.SELECT_LIST,ORD_010_SELECT_ONE", "점이 든 쿼리 ID 도 화면 메서드와 잇는다");
      assert.ok(!usage.usages.some((item) => /\.qxml$/.test(item.file)), "qxml 의 id 선언은 사용처가 아니다");
      const graph = json(root, "call_graph.json");
      assert.ok(graph.edges.some((edge) => edge.from === "PLM.E0.UI.E0_EA_010.Search" && edge.to === "db:PKG_ORDER.SAVE"), "이름만 적은 <procedure> 를 부르는 화면 → 프로시저");
      const code = usage.sqls.filter((item) => item.declared_id === "COMMON.SELECT_CODE" || item.id === "COMMON.SELECT_CODE");
      assert.equal(code.length, 2, "같은 쿼리 ID 의 두 선언이 모두 남는다");
      const codeUse = usage.usages.filter((item) => item.method === "svc.CodeService.Code");
      assert.equal(codeUse.length, 1);
      assert.equal(usage.sqls.find((item) => item.id === codeUse[0].sql_id)?.tables.join(","), "PLM.CODE_M", "사용처는 폴더가 겹치는 선언으로 잇는다");
      const io = existsSync(join(root, "_workspace", "index", "external_io.json")) ? json(root, "external_io.json").communications : [];
      assert.equal(io.filter((item) => item.type === "http").length, 0, "C# 변수 requests 는 http 통신이 아니다");
      const unread = json(root, "_meta.json").unread_sql_candidates || [];
      assert.ok(unread.some((item) => item.extension === ".foo" && item.sql_like >= 3), JSON.stringify(unread));
      assert.ok(!unread.some((item) => item.extension === ".qry"), "설정으로 연 확장자는 후보에서 빠진다");
      const table = COMMANDS.table({ root, table: "CODE_M" });
      assert.equal(table.statement_count_by_type.select, 2, "스키마 없이 물으면 MOM.CODE_M · PLM.CODE_M 둘 다");
      assert.equal(COMMANDS.table({ root, table: "PLM.CODE_M" }).statement_count_by_type.select, 1, "스키마를 붙이면 그 표기만");
      assert.equal(validateHarness({ root, pluginRoot: PLUGIN_ROOT }).status, "PASS");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
