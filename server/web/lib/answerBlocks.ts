// Final rendering still uses the full Markdown document. During generation
// only commit complete paragraphs, keeping unfinished fences and tables intact.
export class AnswerBlocks {
  private finished: string[] = [];
  private buffer = "";
  private cursor = 0;
  private fence = "";

  push(delta:string) {
    this.buffer += delta;
    let end:number;
    while ((end=this.buffer.indexOf("\n",this.cursor))!==-1) {
      const line=this.buffer.slice(this.cursor,end).trimEnd();
      this.cursor=end+1;
      const marker=/^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
      if(marker){
        if(!this.fence)this.fence=marker;
        else if(marker.startsWith(this.fence)&&line.trim()===marker)this.fence="";
      }
      if(!line && !this.fence){
        const block=this.buffer.slice(0,this.cursor).trimEnd();
        if(block)this.finished.push(block);
        this.buffer=this.buffer.slice(this.cursor);
        this.cursor=0;
      }
    }
  }

  snapshot(){
    return {blocks:this.finished.slice(),tail:this.buffer};
  }
}
export type AnswerPreview = ReturnType<AnswerBlocks["snapshot"]>;
