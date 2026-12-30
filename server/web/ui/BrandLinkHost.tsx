import {useContext,useMemo,useRef,useState,type ReactNode} from "react";
import {MarkdownHost} from "../markdown/Markdown";
import {api} from "../lib/api";
import {t} from "../lib/i18n";
import {floatTip} from "../lib/pdfExports";
import {Modal,useConfirm} from "./common";
import {openNoteLink} from "./notes/openNoteLink";
import {enterpriseLinkTarget} from "../../src/libraryLinks";
import type {CompanyBrandPage} from "../../src/org/companySkillTypes";

// Legacy bare brand links in the general assistant use the enterprise context.
// Explicit personal links never probe another library; durable org: links carry IDs.
export function BrandLinkHost({children,personalScope=false}:{children:ReactNode;personalScope?:boolean}) {
  const parent=useContext(MarkdownHost), {ask,node}=useConfirm();
  const [choices,setChoices]=useState<CompanyBrandPage[]|null>(null);
  const fail=(e:unknown)=>floatTip(e instanceof Error?e.message:String(e),undefined,true);
  const personal=()=>openNoteLink("品牌规范",{confirm:ask});
  const company=async(page:CompanyBrandPage)=>{
    setChoices(null);
    try {
      if(!page.id) {
        if(!page.canCreate)throw new Error(t("企业品牌规范不存在，请联系有权限的管理员创建"));
        if(!await ask(t("在企业全员空间创建品牌规范？"),{body:page.company}))return;
        const result=await api<{pages:CompanyBrandPage[]}>("POST","/skills/company-brand?org="+encodeURIComponent(page.org));
        page=result.pages[0];
      }
      if(!page?.id)throw new Error(t("找不到文档或无权访问"));
      await openNoteLink(enterpriseLinkTarget({org:page.org,space:page.space,item:page.id}));
    } catch(e){fail(e);}
  };
  const open=async(full:string)=>{
    const target=full.trim().replace(/\.md$/i,"");
    if(target==="个人品牌规范" || personalScope&&["品牌规范","Brand Guidelines"].includes(target))return personal();
    if(!["品牌规范","企业品牌规范","Brand Guidelines"].includes(target)) {
      if(parent?.openNote)return parent.openNote(full);
      return openNoteLink(full);
    }
    try {
      const {pages}=await api<{pages:CompanyBrandPage[]}>("GET","/skills/company-brand");
      if(pages.length===1)return company(pages[0]);
      if(pages.length>1){setChoices(pages);return;}
      if(target==="企业品牌规范")throw new Error(t("找不到文档或无权访问"));
      await personal();
    }catch(e){fail(e);}
  };
  const openRef=useRef(open);
  openRef.current=open;
  const hostValue=useMemo(()=>({...parent,openNote:(target:string)=>{void openRef.current(target);}}),[parent]);
  return <MarkdownHost.Provider value={hostValue}>
    {children}{node}
    {choices && <Modal title={t("选择品牌规范所在的知识库")} onClose={()=>setChoices(null)}>
      <div className="list">{choices.map(page=><button className="btn" key={page.org} onClick={()=>void company(page)}>{page.company} · {t("全员空间")}</button>)}</div>
    </Modal>}
  </MarkdownHost.Provider>;
}
