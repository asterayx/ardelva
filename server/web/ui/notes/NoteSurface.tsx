import type { ComponentProps, ReactNode } from "react";
import { NoteEditor } from "./NoteEditor";
import { FormatBar } from "./FormatBar";

type Props = ComponentProps<typeof NoteEditor> & {
  toolbar?: ComponentProps<typeof FormatBar>;
  before?: ReactNode;
  outline?: ReactNode;
  split?: ReactNode;
  children?: ReactNode;
};

/** The document canvas is independent of the current library and route. */
export function NoteSurface({ toolbar, before, outline, split, children, ...props }: Props) {
  return (
    <>
      {!props.readOnly && toolbar && <FormatBar key={props.note.id} {...toolbar} />}
      {before}
      <div className={`notes-body${split ? " has-split" : ""}`}>
        <div className="notes-scroll">
          <div className="notes-page">
            <NoteEditor key={props.note.id} {...props} />
            {children}
          </div>
        </div>
        {split}
        {!split && outline}
      </div>
    </>
  );
}
