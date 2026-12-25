const project = await eda.dmt_Project.createProject('PCB Smart Scale acceptance fixture ' + Date.now());
if (!project || !await eda.dmt_Project.openProject(project)) throw Error('无法建立独立测试工程');
const pcb = await eda.dmt_Pcb.createPcb();
if (!pcb || !await eda.dmt_EditorControl.openDocument(pcb) || !await eda.dmt_EditorControl.waitForDocumentReady(pcb)) throw Error('测试 PCB 未就绪');
return await eda.dmt_SelectControl.getCurrentDocumentInfo();
