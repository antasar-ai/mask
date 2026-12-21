import { describe, expect, it } from 'vitest';
import { HandlerRegistry } from './registry.ts';
import { fromUtf8, utf8 } from './encoding.ts';
import { textFallbackHandler, textFamilyHandlers } from './text-family.ts';
import { bpmnHandler } from './xmlfile.ts';
import { MaskJob, type JobFile } from '../job.ts';
import { collectSegments, namesModel, rewriteWith, testLexicon } from '../testing.ts';

const BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" xmlns:bioc="http://bpmn.io/schema/bpmn/biocolor/1.0" id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn" exporter="Camunda Modeler" exporterVersion="5.20.0">
  <bpmn:collaboration id="Collaboration_0x1">
    <bpmn:participant id="Participant_Helix" name="Helix Logistik GmbH" processRef="Process_Rechnung" />
  </bpmn:collaboration>
  <bpmn:process id="Process_Rechnung" name="Rechnungsfreigabe" isExecutable="true">
    <bpmn:laneSet id="LaneSet_1">
      <bpmn:lane id="Lane_Mueller" name="Buchhaltung (Anna Müller)"><bpmn:flowNodeRef>Task_Pruefen</bpmn:flowNodeRef></bpmn:lane>
      <bpmn:lane id="Lane_Zimmermann" name="Geschäftsführung Rolf Zimmermann"><bpmn:flowNodeRef>Task_Freigabe_Zimmermann</bpmn:flowNodeRef></bpmn:lane>
    </bpmn:laneSet>
    <bpmn:startEvent id="StartEvent_1" name="Rechnung eingegangen" />
    <bpmn:userTask id="Task_Pruefen" name="Rechnung prüfen" camunda:assignee="amueller" camunda:candidateGroups="buchhaltung">
      <bpmn:documentation>Anna Müller prüft die Rechnung. Rückfragen an anna.mueller@helix-logistik.de oder Tel. 089 1234567.</bpmn:documentation>
      <bpmn:outgoing>Flow_ja</bpmn:outgoing>
    </bpmn:userTask>
    <bpmn:exclusiveGateway id="Gateway_1abc" name="Betrag &gt; 5.000 EUR?" />
    <bpmn:sequenceFlow id="Flow_ja" name="ja" sourceRef="Gateway_1abc" targetRef="Task_Freigabe_Zimmermann"><bpmn:conditionExpression>\${betrag &gt; 5000}</bpmn:conditionExpression></bpmn:sequenceFlow>
    <bpmn:userTask id="Task_Freigabe_Zimmermann" name="Freigabe durch Rolf Zimmermann" camunda:assignee="rzimmermann" />
    <bpmn:scriptTask id="Script_1" name="Mail senden" scriptFormat="javascript"><bpmn:script>sendMail("rolf.zimmermann@helix-logistik.de")</bpmn:script></bpmn:scriptTask>
    <bpmn:textAnnotation id="TextAnnotation_1"><bpmn:text>Vertretung: Max Koch</bpmn:text></bpmn:textAnnotation>
  </bpmn:process>
  <bpmndi:BPMNDiagram id="BPMNDiagram_1"><bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement="Collaboration_0x1">
    <bpmndi:BPMNShape id="Lane_Mueller_di" bpmnElement="Lane_Mueller" bioc:stroke="#1e88e5"><dc:Bounds x="270" y="80" width="100" height="80" /></bpmndi:BPMNShape>
    <bpmndi:BPMNShape id="Task_Freigabe_Zimmermann_di" bpmnElement="Task_Freigabe_Zimmermann"><dc:Bounds x="470" y="80" width="100" height="80" /><bpmndi:BPMNLabel><dc:Font name="Arial" size="11" /></bpmndi:BPMNLabel></bpmndi:BPMNShape>
  </bpmndi:BPMNPlane></bpmndi:BPMNDiagram>
</bpmn:definitions>
`;

const file = (path: string, text: string): JobFile => {
  const bytes = utf8(text);
  return { path, size: bytes.length, read: async () => bytes };
};

async function mask(path: string, text: string) {
  const f = file(path, text);
  const job = new MaskJob(testLexicon(), new HandlerRegistry([...textFamilyHandlers, textFallbackHandler]), { seed: 'bpmn' });
  await job.scanFile(f);
  await job.classify(namesModel(['Anna Müller', 'Rolf Zimmermann', 'Max Koch'], ['Helix Logistik GmbH', 'Helix']));
  const out = await job.writeFile(f);
  return { result: job.files.get(path)!, out: out && fromUtf8(out.bytes) };
}

const attr = (xml: string, re: RegExp) => [...xml.matchAll(re)].map((m) => m[1]!);

describe('BPMN models', () => {
  it('takes .bpmn, .dmn and BPMN saved as .xml, not other XML', () => {
    const head = utf8(BPMN.slice(0, 600));
    expect(bpmnHandler.accepts('p.bpmn', head)).toBe(true);
    expect(bpmnHandler.accepts('d.dmn', utf8('<definitions/>'))).toBe(true);
    expect(bpmnHandler.accepts('p.bpmn20.xml', head)).toBe(true);
    expect(bpmnHandler.accepts('p.xml', utf8('<?xml version="1.0"?><Project/>'))).toBe(false);
  });

  it('masks labels, text, logins and scripts, keeps the process wording and layout', async () => {
    const { result, out } = await mask('Rechnung.bpmn', BPMN);
    expect(result).toMatchObject({ status: 'written', handler: 'bpmn' });
    for (const leak of ['Müller', 'Mueller', 'mueller', 'Zimmermann', 'zimmermann', 'Helix', 'helix', 'Koch', '1234567']) expect(out).not.toContain(leak);
    for (const kept of ['name="Rechnungsfreigabe"', 'name="Rechnung prüfen"', 'name="Betrag &gt; 5.000 EUR?"', '${betrag &gt; 5000}', 'x="270"', '<dc:Font name="Arial"', 'bioc:stroke="#1e88e5"', 'camunda:candidateGroups="buchhaltung"', 'id="Gateway_1abc"'])
      expect(out).toContain(kept);
    // labels read like text, with marked stand-ins; scripts and IDs get plain ones
    expect(out).toMatch(/name="Buchhaltung \(\[\[[^\]]+\]\]\)"/);
    expect(out).toMatch(/<bpmn:script>sendMail\("[\w.-]+@[\w.-]+\.example"\)<\/bpmn:script>/);
  });

  it('renames IDs the same way everywhere, so every reference still resolves', async () => {
    const { out } = await mask('Rechnung.bpmn', BPMN);
    const ids = new Set(attr(out!, / id="([^"]+)"/g));
    const refs = [...attr(out!, /(?:Ref|bpmnElement)="([^"]+)"/g), ...attr(out!, /<bpmn:(?:flowNodeRef|outgoing)>([^<]+)</g)];
    expect(refs.length).toBe(9);
    for (const r of refs) expect(ids.has(r)).toBe(true);
    for (const id of ids) expect(id).toMatch(/^[\p{L}_][\p{L}\p{N}_.-]*$/u);
    expect([...ids].some((id) => /^Task_Freigabe_\w+$/.test(id) && !id.endsWith('Zimmermann'))).toBe(true);
  });

  it('fails a model whose references would break, rather than writing it', async () => {
    const xml = '<definitions><process id="P"><lane id="Lane_Mueller"/><lane id="Lane_Max"/></process><shape bpmnElement="Lane_Mueller"/></definitions>';
    // a rewrite that renames the id but not the reference
    const ids = await rewriteWith(bpmnHandler, utf8(xml), { Mueller: 'Max' }, 'p.bpmn').catch((e: Error) => e.message);
    expect(ids).toMatch(/same name|would break/);
  });

  it('emits labels as text and references as IDs', async () => {
    const segs = await collectSegments(bpmnHandler, utf8(BPMN), 'p.bpmn');
    expect(segs.find((s) => s.text === 'Buchhaltung (Anna Müller)')!.ctx).toMatchObject({ kind: 'paragraph', field: 'lane' });
    expect(segs.find((s) => s.text === 'Task_Pruefen')!.ctx.kind).toBe('file-name');
    expect(segs.find((s) => s.text === 'amueller')!.ctx).toMatchObject({ kind: 'attribute', field: 'assignee' });
    expect(segs.some((s) => s.text === 'Arial' || s.text === '#1e88e5' || s.text === '270')).toBe(false);
  });

  it('keeps generated IDs and settings out of the read, but not IDs a person named', async () => {
    const xml = '<definitions><process id="Process_1"><task id="Activity_17wdrqp" name="Prüfen"/><task id="sid-5A1B2C3D-0E4F-4A5B-9C8D-112233445566"/><task id="_6f2c9a1e"/><startEvent id="StartEvent_1"/><sequenceFlow id="Flow_0x3fj2k" sourceRef="StartEvent_1" targetRef="Activity_17wdrqp"/><lane id="Lane_Mueller"/><task id="Pruefung2"/><extensionElements><signavio:signavioMetaData metaKey="bgcolor" metaValue="#ffffcc"/><signavio:signavioMetaData metaKey="verantwortlich" metaValue="Anna Müller"/></extensionElements></process></definitions>';
    const texts = (await collectSegments(bpmnHandler, utf8(xml), 'p.bpmn')).map((s) => s.text);
    expect(texts).toEqual(['Prüfen', 'Lane_Mueller', 'Pruefung2', 'Anna Müller']);
  });
});
