import { BrowserRouter, Routes, Route } from 'react-router-dom';

function Dashboard() {
  const modules = [
    { id: 1, title: "Module 01: Legal Framework & Governance", desc: "Statutory legal register, OHSA §16(1) and §16(2) appointment structures, and legal liability framework.", link: "/01_legal_framework.html" },
    { id: 2, title: "Module 02: Risk Assessment (HIRA)", desc: "Baseline risk assessments, HIRA register matrices, and high-risk task identification protocols.", link: "/02_hira.html" },
    { id: 3, title: "Module 03: Incident Reporting & COIDA", desc: "Injury on duty procedures, W.CL.2 claim submission workflows, and GAR Annexure 1 registers.", link: "/03_incident_reporting_coida.html" },
    { id: 4, title: "Module 04: Standard Operating Procedures", desc: "Safe work procedures for tractors, chainsaws, road maintenance, water treatment, and first aid.", link: "/04_sop_safe_work.html" },
    { id: 5, title: "Module 05: Workplace Safety & Housekeeping", desc: "Workshop safety, plant & machinery maintenance standards, personal protective equipment (PPE), and facility housekeeping.", link: "/05_workplace_safety.html" },
    { id: 6, title: "Module 06: Emergency Preparedness", desc: "Fire safety procedures, veld fire response protocols, evacuation planning, and emergency numbers.", link: "/06_emergency_fire_safety.html" },
    { id: 7, title: "Module 07: Hazardous Substances & Environment", desc: "Hazardous Chemical Substances (HCS) register, Safety Data Sheets (SDS), spill control, and waste protocols.", link: "/07_hazmat_environmental.html" },
    { id: 8, title: "Module 08: Inspections & Checklists", desc: "Routine daily/weekly inspection checklists for vehicles, tractors, slashers, first aid kits, and fire gear.", link: "/08_checklists_inspections.html" },
    { id: 9, title: "Module 09: Contractor Management", desc: "Section 37(2) mandatory legal agreements, contractor vetting, COIDA compliance, and environmental rules.", link: "/09_contractor_management.html" },
    { id: 10, title: "Module 10: Audit & Continuous Improvement", desc: "Annual OHS audit scorecards, monthly committee reviews, CAPA logs, and corrective action tracking.", link: "/10_audit_continuous_improvement.html" },
  ];

  return (
    <div className="max-w-[950px] mx-auto my-0 sm:my-[30px] p-4 sm:p-[30px] bg-white sm:border border-[#cbd5e0] sm:shadow-sm">
      <header className="bg-[#1a365d] text-white p-5 sm:p-[30px] rounded-lg mb-5 sm:mb-[30px] border-b-[5px] border-[#2b6cb0] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-[17pt] sm:text-[22pt] m-0 mb-[8px] sm:mb-[10px] leading-tight">Cathkin Estates OHS Governance Framework</h1>
          <div className="text-[10.5pt] sm:text-[12pt] text-[#e2e8f0] font-light">Operational Health & Safety Management System | Cathkin Estates HOA</div>
        </div>
        <a href="/08_notifications.html" className="inline-block bg-[#2b6cb0] text-white py-[10px] px-[16px] rounded text-[9.5pt] font-bold hover:bg-[#3182ce] transition-colors shrink-0 self-start sm:self-center border border-[#63b3ed]/40">
          🔔 Notification Contacts &amp; Reports
        </a>
      </header>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-5 mt-4 sm:mt-5">
        {modules.map((m) => (
          <div key={m.id} className="bg-white p-4 sm:p-[22px] rounded-lg shadow-sm border border-[#cbd5e0] border-l-[5px] border-l-[#3182ce] flex flex-col justify-between">
            <h2 className="text-[12.5pt] sm:text-[13pt] text-[#1a365d] font-bold mt-0">{m.title}</h2>
            <p className="text-[9.5pt] sm:text-[10pt] text-[#4a5568] mb-[16px] leading-relaxed">{m.desc}</p>
            <div className="flex flex-wrap gap-2 items-center">
              <a href={m.link} className="inline-block bg-[#3182ce] text-white py-[9px] px-[16px] rounded text-[9.5pt] font-bold hover:bg-[#1a365d] transition-colors">Open Module {m.id.toString().padStart(2, '0')} &rarr;</a>
              {m.id === 8 && (
                <a href="/08_notifications.html" className="inline-block bg-[#edf2f7] text-[#1a365d] py-[9px] px-[14px] rounded text-[9pt] font-bold hover:bg-[#e2e8f0] transition-colors border border-[#cbd5e0]">🔔 Contacts &amp; Alerts</a>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-8 sm:mt-10 pt-[18px] border-t-2 border-[#e2e8f0] flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 text-[9.5pt] sm:text-[10pt] font-bold text-[#718096]">
        <span>Cathkin Estates Homeowners Association &copy; OHS Governance System</span>
        <button onClick={() => window.print()} className="bg-[#1a365d] text-white py-[9px] px-[18px] border-none rounded cursor-pointer font-bold text-[9.5pt] hover:bg-[#2b6cb0] transition-colors w-full sm:w-auto">Print Index Dashboard</button>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Dashboard />} />
      </Routes>
    </BrowserRouter>
  );
}
