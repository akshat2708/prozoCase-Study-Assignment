// import React, { useEffect } from "react";
// import { Routes, Route, useLocation } from "react-router-dom";

// import Navbar from "./components/Navbar";
// import Home from "./components/Home";
// import Services from "./components/Services";
// import FAQ from "./components/FAQ";
// import Contact from "./components/Contact";
// import Footer from "./components/Footer";
// import ReactGA from "react-ga4";
// import Privacy from "./pages/Privacy";
// import Term from "./pages/Term";
// import OurServicesPage from "./components/extra/OurServicesPage";
// import Aboutus from "./components/extra/Aboutus";
// import QNA from "./components/extra/QNA";
// import Contactuspr from "./components/extra/Contactuspr";

// import Trustbar from "./components/Trustbar";
// import WhyNextserv from "./components/Why";
// import Process from "./components/Process";
// import Whyus from "./components/WhyUS";
// import Features from "./components/Features";

// function ScrollToTop() {
//   const { pathname } = useLocation();

//   useEffect(() => {
//     window.scrollTo({
//       top: 0,
//       behavior: "smooth",
//     });
//   }, [pathname]);

//   return null;
// }

// function App() {
//   useEffect(() => {
//     ReactGA.initialize("G-6RHVE5T76Y");
//     ReactGA.send({
//       hitType: "pageview",
//       page: window.location.pathname,
//     });
//   }, []);

//   return (
//     <div className="min-h-screen bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-purple-950 via-slate-950 to-pink-950/20 text-gray-100 selection:bg-pink-500/30 selection:text-white">
//       <ScrollToTop />

//       <Navbar />

//       <Routes>
//         <Route
//           path="/"
//           element={
//             <>
//               <Home />
//              <Features></Features>
//               <Trustbar></Trustbar>
//                  <Services />
//                  <WhyNextserv></WhyNextserv>
//                  <Process></Process>
//               <Contact />
           
        
//             </>
//           }
//         />

//         <Route path="/privacy-policy" element={<Privacy />} />
//         <Route path="/terms-conditions" element={<Term />} />
//         <Route path="/services/id=514fee" element={<OurServicesPage />} />
//             <Route path="/aboutus/eejoi1u2o@2==" element={<Aboutus />} />
//         <Route path="/Nextserv/eejoi1u2o@2==" element={<Whyus />} />
//            <Route path="/Dashboard/FAQ" element={<QNA />} />
//              <Route path="/Dashboard/contactus" element={<Contactuspr />} />
//       </Routes>

//       <Footer />
//     </div>
//   );
// }

// export default App;



import React, { useState } from 'react'
import ParRead from './ParRead'
import PFESI from './PFESI'

const JOBS = [
  { id: 'Batch 014', type: 'Parcel photos', items: 240, status: 'Processing 62%', done: false },
  { id: 'December wages', type: 'PF and ESIC', items: 180, status: 'Ready to download', done: true },
  { id: 'Batch 013', type: 'Parcel photos', items: 96, status: 'Ready to download', done: true },
]

const TOOLS = {
  parcel: {
    title: 'Parcel reader',
    desc: 'Extract tracking numbers, weights, and dimensions from parcel photos into a CSV sheet.',
    steps: 'Upload photos → Read labels → Review flags → CSV',
    cta: 'Start parcel reader',
    component: <ParRead />,
  },
  pfesi: {
    title: 'PF and ESIC check',
    desc: 'Reconcile payroll files to confirm each worker’s deductions were actually deposited.',
    steps: 'Upload 3 files → Match rows → Review issues → Excel',
    cta: 'Start PF and ESIC check',
    component: <PFESI />,
  },
}

export default function App() {
  const [active, setActive] = useState(null)

  return (
    <div className="flex min-h-screen bg-slate-50 font-sans text-slate-900">
      <aside className="flex w-60 shrink-0 flex-col gap-1 bg-slate-900 px-4 py-6">
        <div className="px-3 pb-6 text-xl font-bold tracking-tight text-white">OpsCheck</div>
        <button
          onClick={() => setActive(null)}
          className={`rounded-lg px-3 py-2.5 text-left text-sm font-medium transition ${
            active === null
              ? 'bg-slate-800 text-white'
              : 'text-slate-400 hover:bg-slate-800/60 hover:text-white'
          }`}
        >
          Home
        </button>
        {Object.entries(TOOLS).map(([key, tool]) => (
          <button
            key={key}
            onClick={() => setActive(key)}
            className={`rounded-lg px-3 py-2.5 text-left text-sm font-medium transition ${
              active === key
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:bg-slate-800/60 hover:text-white'
            }`}
          >
            {tool.title}
          </button>
        ))}
      </aside>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-7 px-8 py-10">
        <header>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            What do you want to do today?
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Upload files, then download the verified results.
          </p>
        </header>

        <div className="grid gap-6 md:grid-cols-2">
          {Object.entries(TOOLS).map(([key, tool]) => (
            <section
              key={key}
              className="flex flex-col rounded-xl border border-slate-200 bg-white p-6 shadow-sm"
            >
              <h2 className="text-lg font-semibold text-slate-900">{tool.title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-slate-500">{tool.desc}</p>
              <p className="my-4 rounded-md bg-slate-100 px-3 py-2 text-xs font-medium text-slate-700">
                {tool.steps}
              </p>
              <button
                onClick={() => setActive(key)}
                className="mt-auto w-fit rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-blue-700"
              >
                {tool.cta}
              </button>
            </section>
          ))}
        </div>

        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="mb-4 text-lg font-semibold text-slate-900">Recent jobs</h2>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-semibold uppercase tracking-wider text-slate-500">
                  <th className="px-3 py-3">Job</th>
                  <th className="px-3 py-3">Type</th>
                  <th className="px-3 py-3">Items</th>
                  <th className="px-3 py-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {JOBS.map((job) => (
                  <tr key={job.id} className="hover:bg-slate-50/70">
                    <td className="px-3 py-3.5 font-medium text-slate-900">{job.id}</td>
                    <td className="px-3 py-3.5 text-slate-600">{job.type}</td>
                    <td className="px-3 py-3.5 text-slate-600">{job.items}</td>
                    <td className="px-3 py-3.5">
                      <span
                        className={`inline-block rounded-full px-2.5 py-1 text-xs font-medium ${
                          job.done
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-blue-100 text-blue-800'
                        }`}
                      >
                        {job.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </main>

      {active && (
        <div className="fixed inset-0 z-50 flex flex-col bg-slate-50">
          <header className="flex items-center justify-between bg-slate-900 px-7 py-3.5">
            <h2 className="text-lg font-semibold text-white">{TOOLS[active].title}</h2>
            <button
              onClick={() => setActive(null)}
              className="rounded-md border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-slate-700"
            >
              Close ✕
            </button>
          </header>
          <div className="mx-auto w-full max-w-4xl flex-1 overflow-y-auto p-8">
            {TOOLS[active].component}
          </div>
        </div>
      )}
    </div>
  )
}